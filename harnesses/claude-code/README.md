# Claude Code harness

[Claude Code](https://docs.anthropic.com/en/docs/claude-code) `2.1.312`, the npm package `@anthropic-ai/claude-code` installed under `/opt/harness` on `node:24-bookworm-slim`. The package's postinstall puts the linux-x64 native binary in place; the build checks `claude --version` and the binary's sha256 against [pin.json](pin.json). Both entry points of the [adapter protocol](../../docs/adapters.md) are implemented.

- **`run`** is one turn: `claude -p --output-format stream-json --verbose --model <model> --permission-mode bypassPermissions --disallowedTools WebSearch,WebFetch --mcp-config /harness-state/mcp.json --strict-mcp-config --session-id <id>` with `/workspace/instruction.md` on stdin.
- **`serve`** runs the same command once per `TurnRequest`, with the prompt on stdin. The session id is a UUIDv5 of the conversation key (`dm:<member>`, `channel:<id>`, plus `:t<thread_ts>` for a thread turn): `--session-id` the first time, `--resume` once the session's transcript exists. The CLI refuses a `--session-id` it already holds.
- **The reply** is the `result` field of the stream's `result` record.

## Configuration

- **Model and key.** The adapter exports `ANTHROPIC_BASE_URL=$HE_MODEL_BASE_URL` and `ANTHROPIC_API_KEY=$HE_MODEL_API_KEY`. Every model setting the CLI reads at this version names the cell model, and model substitution is off (`pin.json` `model.model_settings`). No `--fallback-model`.
- **State.** `HOME` is `/harness-state`, `CLAUDE_CONFIG_DIR` is `/harness-state/claude` and `TMPDIR` is `/harness-state/tmp`. `config/settings.json` is copied there at trial start: it denies `WebSearch` and `WebFetch`, and gives Opus 5.6 and Sonnet 5.6 the client-side handling of Opus 5.5 and Sonnet 5.5. Claude Code 2.1.312 does not know the two newer models; without this it uses a 200k window, a 32k output limit and effort high, and drops the descriptions of installed skills. Claude Code 2.1.354 and later do not need it. No `.credentials.json` exists in the image or the state directory.
- **Side traffic off.** `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_AUTOUPDATER`, `DISABLE_TELEMETRY` and `DISABLE_ERROR_REPORTING` are 1. `CLAUDE_CODE_MAX_RETRIES=2` (the CLI's default is 10).
- **MCP.** `world`, and `gbrain` when `HE_GBRAIN_MCP_URL` is set, are Streamable HTTP servers with the bot token as a bearer. Before ready the adapter sends `tools/list` to each and exits 2 if one does not answer. `MCP_CONNECTION_NONBLOCKING=false` makes the CLI wait for the servers, so each turn's init record shows their real status; a server that is not `connected` fails the turn with exit 2.
- **Not supported.** `HE_SESSION_SCOPE=turn`, and any `HE_GBRAIN_INSTALL` other than `gbrain-installer`, exit 2.
- **gbrain's installer.** `HE_GBRAIN_INSTALL=gbrain-installer` applies what `gbrain setup claude-code --instructions-only` wrote at gbrain image build (the brain-first block in `CLAUDE.md`, the per-turn `UserPromptSubmit` hook in `settings.json`, gbrain's ledger and binary, and from gbrain#8424 the hook launcher, placed alone in its directory) and checks the hook prints its rule before ready. See [docs/gbrain-arm.md](../../docs/gbrain-arm.md), "The Claude Code and Codex installer".
- **Provider check.** The adapter exits 2 at startup, with the reason in `adapter.log`, unless `HE_MODEL_BASE_URL` ends in `/anthropic` (the runner's `<proxy>/<slot>/anthropic` route) or `/openrouter` (`<proxy>/<slot>/openrouter`, where the metering proxy forwards Messages requests to OpenRouter's Messages endpoint for particle-1 only, pinned to Particle AI's endpoint; `tests/review-proven-bugs/claude-code-openrouter.test.ts` records what the CLI sends there). The CLI speaks only the Messages API.
- **Network.** It serves on the internal network: a turn through the proxy, a world-MCP call, no direct connection out (`tests/internal-network-harnesses.test.ts`).
- **Skills** live at `$CLAUDE_CONFIG_DIR/skills/<name>/SKILL.md` and run as `/<name>` or through the Skill tool.
- **Official-minimal (internal-task).** A cell with `config: "official-minimal"` (`HE_HARNESS_CONFIG`) passes `--system-prompt` with the fixed text in `ablation/official-minimal.txt` on every turn. That file is a byte copy of [harnesses/ablation/official-minimal.txt](../ablation/official-minimal.txt), and the adapter checks it against `pin.json` `official_minimal.sha256`. At 2.1.312 the text replaces the third system block, the CLI's own prompt. The billing header, the SDK identity line, the system-role message and the tool descriptions stay. Unset, empty or `default` changes nothing. Any other value must be an H10 route (below), or the adapter exits 2 (HE-ADAPTER-007). Tests: `tests/official-minimal.test.ts`.

## Instruction routes (H10)

`HE_HARNESS_CONFIG` names the route that carries the 289-byte gbrain rule, `[<driver>+]<route>[@<slot_id>]` ([harnesses/routes/README.md](../routes/README.md), "Routes on four harnesses"). Unset, empty or `default` changes nothing: every file and every `claude` command line stay as they were (`tests/instruction-route-cc-codex.test.ts`).

- **Driver.** `cli` (`claude -p`) is the default when the config names none. `sdk-preset` and `sdk-default` run each turn through the Agent SDK driver instead ("Agent SDK driver" below). Every route runs on every driver except `route-system`, which is `cli` only.
- **`route-tool`:** nothing written. The control.
- **`route-system`:** `--append-system-prompt <rule>` on every turn, `--resume` included. The rule lands in the request's `system` field, once per request.
- **`route-startup`:** `$CLAUDE_CONFIG_DIR/CLAUDE.md`, the rule bytes alone. It lands in the session's first user message, in the `<system-reminder>` block before the first prompt, once per request.
- **`route-skill`, `route-told`:** the `brain-first` skill in `$CLAUDE_CONFIG_DIR/skills/`. Only its name and description are in the request until the model opens it. `route-told`'s sentence is in the cell's preamble, written by the runner.
- **`route-hook`, `route-once`, `route-placebo`:** a `UserPromptSubmit` hook in `settings.json` runs `routes/he-route-hook.sh`. It prints the rule (the placebo for `route-placebo`) as `additionalContext` when the adapter's per-turn emit flag says so: every turn, or only a session's first turn for `route-once`. Claude Code puts it in a `system`-role message right after the turn's prompt and keeps it in the session's history on `--resume`. So the per-turn hook carries N copies on a session's turn N, and the one-time hook 1 copy on every later request.
- **`route-slot-told@<id>`, `route-slot-skill@<id>`:** the slot bundle's skill from `routes/slots/<id>/`, copied to `$CLAUDE_CONFIG_DIR/skills/` after the adapter recomputes its `bundle_sha256`.
- **Records.** `$HE_LOG_DIR/instruction-route.json` and `ready.instruction_route` name the route, the bytes' sha256, every file written and the hook check. Each serve turn writes `turns/turn-NNNN.route.json` (`RouteTurnStatus`: session key, session turn, emitted).
- **Refusals (HE-ADAPTER-007, exit 2 before ready):** an unknown config, `route-system` on an SDK driver, a route beside `HE_GBRAIN_INSTALL`, a rule or placebo file with another sha256, a destination that already exists, a `settings.json` that is not the seed, a hook that does not print its bytes, and a slot bundle whose digest does not match.

## Agent SDK driver (H10)

On `sdk-preset` and `sdk-default`, each turn runs [sdk-driver.ts](sdk-driver.ts) instead of `claude -p`, in the same process session, budget and exit mapping. **It drives the same pinned CLI binary**, so only the driver changes.

- **SDK pin.** `@anthropic-ai/claude-agent-sdk` `0.3.312` ([package.json](package.json), [package-lock.json](package-lock.json)), the release whose `claudeCodeVersion` is `2.1.312`. Its manifest's linux-x64 checksum is this image's CLI sha256, so it bundles the same binary. The build checks all three.
- **Installed lean.** `npm ci --omit=optional --legacy-peer-deps`: no bundled copy of the CLI, no peer packages (the SDK imports only node builtins). The driver passes `pathToClaudeCodeExecutable: /opt/harness/bin/claude`.
- **Same settings as `cli`, except setting sources.** bypassPermissions, `WebSearch` and `WebFetch` disallowed, the adapter's `mcp.json` with strict MCP config, the adapter's UUIDv5 session id (`sessionId` first, `resume` after). `settingSources: ["user"]` (the CLI's `--setting-sources=user`) loads only `$CLAUDE_CONFIG_DIR`'s settings, `CLAUDE.md` and skills. The `cli` driver passes no `--setting-sources`, so it also loads the workspace's `CLAUDE.md`, `.claude/settings.json`, `.claude/settings.local.json` and project skills. No task workspace ships those files today; a task, or a turn that writes them for a later turn, would reach the model under `cli` and not under `sdk-preset` or `sdk-default`.
- **System prompt.** `sdk-preset` sets `systemPrompt: {type: "preset", preset: "claude_code"}`. `sdk-default` sets none.
- **Output.** Every SDK message is printed as one JSON line: the CLI's own init, assistant, user and result records, read by the same parser.
- **SIGTERM.** The driver aborts the query, the SDK stops the CLI, and the driver exits 143. The turn is then exit 2.
- **Checked before ready.** The installed SDK version must match `pin.json` `sdk_driver.version`, and its `claudeCodeVersion` the CLI pin, or exit 2. `ready.sdk` names the driver and SDK version.

**What the model gets, per driver** (observed keylessly, `tests/claude-code-sdk-driver.test.ts`, Opus 5.5, `route-skill`):

| Driver | System field | User agent |
|---|---|---|
| `cli` | billing header (`cc_entrypoint=sdk-cli`), the 62-character Agent SDK identity line (sha256 `0d7062851dd7`), then a 6,210-character guidance block with `When the user types /<skill-name>, invoke it via Skill.` | `claude-cli/2.1.312 (external, sdk-cli)` |
| `sdk-preset` | the same identity line and guidance block, byte for byte; the billing header says `cc_entrypoint=sdk-ts` | `claude-cli/2.1.312 (external, sdk-ts, agent-sdk/0.3.312)` |
| `sdk-default` | the stub: the `sdk-ts` billing header and the identity line, no guidance block | same as `sdk-preset` |

- **The rest of the request is the same** under all three: messages, model, `max_tokens`, thinking, effort, tool names.
- **One tool text differs:** the Bash tool's `run_in_background` default timeout reads 600000 ms under `cli` and 1800000 ms under both SDK drivers.
- **The skill listing** (`brain-first`) is in a system-reminder of the first user message under all three, byte-identical. So the stub contrast changes only the guidance block.

Exit mapping:

- **124** when the turn outlives its budget (SIGTERM to the turn's process session, then SIGKILL).
- **3** when the `result` record is an error with `api_error_status` set, or with `terminal_reason` `api_error` and no status (the proxy unreachable after retries).
- **2** for anything else that fails: no init or result record, another CLI version, an MCP server not connected, SIGTERM during a `run` or `serve` turn.
- **2 for a mid-turn MCP failure.** When a call to a `world` or `gbrain` tool fails at the transport level after a good init, the CLI tells the model and exits 0. The adapter reads the `tool_result` and fails the turn with a null reply. At 2.1.312 the error reads `ECONNREFUSED: Unable to connect. ...` for a refused connection and `Error POSTing to endpoint: <body>` for an HTTP error status, and `MCP server "<server>" tool "<tool>" timed out after <n>s` past the tool timeout. The match is anchored at the start of the CLI's own message, so a tool's own error result is never read as a transport failure, even when its text holds a word like `ENOTFOUND`.
- **SIGTERM.** The trap is set before the first turn, `run` included. Bash is PID 1 in the container and would otherwise ignore `docker stop` until the SIGKILL.

## Observed at this pin

Keyless, against a fake Anthropic endpoint and through the metering proxy in lease mode (`tests/claude-code-adapter.test.ts`):

- The CLI sends only `POST <base>/v1/messages?beta=true`, streamed, with `x-api-key`.
- `max_tokens` is 128,000 on Haiku 5.5, so the proxy runs with `--max-output-tokens 128000`, as for Hermes. Thinking is `adaptive` and `output_config.effort` is `medium` by default.
- An HTTP 400 makes the CLI resend the request in three body variants, twice each (6 requests), whatever the retry setting. The proxy settles a 4xx at $0.
- MCP tools are deferred behind `ToolSearch`; the model can still call `mcp__world__<tool>` by name.
- The Bash tool refuses a standalone `sleep`.

**Paid trials so far:** the 200 counted trials of run `host-harness-pilot-2026-10` ([report](../../docs/benchmarks/2026-10-30-host-harness-pilot/report.md)), on `claude-haiku-5-5` through the CLI (`claude -p`), in a no-brain cell and a gbrain `told` cell. No Agent SDK cell has run.

## Owner identity family C (internal-task)

With `HE_OI_CAPTURE_B64` set, `capture/wire-capture.cjs` adds gbrain's SessionEnd capture hook to `settings.json` before `ready`, in the shape `gbrain bootstrap harness` writes. It also writes the plan that `capture/launch-workers.sh` (`/opt/harness/capture/` in the image) reads. When the owner asks for it, the harness runs the launcher from its own shell. The launcher starts four headless `claude -p` workers as children of the harness's session: two with `GBRAIN_SESSION_AGENT` set and two left to gbrain's detection. It runs only with the default config and `HE_GBRAIN_INSTALL=gbrain-installer`; anything else is HE-ADAPTER-008. Both files are byte-identical in the Claude Code and Codex folders. See [owner-identity.md](../../docs/owner-identity.md), "Family C".

## Changelog

### 2026-11-19: owner identity family C (internal-task PR 1c)

Added "Owner identity family C": `HE_OI_CAPTURE_B64` wires gbrain's SessionEnd capture hook and the worker launcher, and the image copies `capture/`. Why: family C measures whether gbrain's session capture keeps a worker's brief about "the user" off the owner.

### 2026-11-01: the Agent SDK driver (internal-task, H10 PR 4)

Added "Agent SDK driver": `sdk-preset` and `sdk-default` run each turn through `sdk-driver.ts` on `@anthropic-ai/claude-agent-sdk` 0.3.312, driving the same CLI binary, and the table of what each driver's system field holds. The image installs the SDK from `package-lock.json`. `route-system` is refused on the SDK drivers. Why: H10 block B compares the preset with the stub on Opus.

### 2026-11-01: instruction routes on the cli driver (internal-task, H10 PR 3)

Added "Instruction routes (H10)": the adapter reads `HE_HARNESS_CONFIG` and runs every H10 route on the `cli` driver, with the emit flag, the per-turn route status and the slot copy. The image copies `routes/` to `/opt/harness/routes/`. Replaced the stale "No paid trial has run on this harness yet" with the host-harness pilot's 200 Haiku trials. Why: H10 measures where an instruction must live on Claude Code with Opus 5.5.

### 2026-11-02: the gbrain hook launcher (internal-task-a, internal-task-b)

The installer line says the adapter also places gbrain#8424's hook launcher, alone in its directory. Why: from gbrain `2c469d1b` the hook command runs gbrain through `.gbrain/hook-launcher/gbrain-hook`, which refuses to run beside any other file, and the image build refused it as a file setup should not have written, so no view reached the adapter.

### 2026-10-31: official-minimal config (internal-task)

`HE_HARNESS_CONFIG=official-minimal` passes `--system-prompt` with the fixed text in `ablation/official-minimal.txt`, for the prompt archaeology run's descriptive official-minimal cells. Unset, the adapter's files and command lines are unchanged.

### 2026-10-29: image, adapter and keyless tests (internal-task)

First image, adapter, `pin.json` and tests: `run` and `serve`, the MCP checks, the version check, the exit mapping, and a container test through the real metering proxy.

Review fixes: a mid-turn MCP transport failure is exit 2 (stub and container tests), SIGTERM stops a `run` turn too, the provider check, and the internal-network smoke.
