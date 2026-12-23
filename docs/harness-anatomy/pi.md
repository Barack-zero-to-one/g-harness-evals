# Pi: what it sends the model

**Pin:** `@earendil-works/pi-coding-agent@1.5.0` (MIT, npm integrity `sha512-xNDZ5kqo...MJaQ==`, matching [harnesses/pi/pin.json](../../harnesses/pi/pin.json) and [scripts/frontier-harbor/pin.json](../../scripts/frontier-harbor/pin.json)). **Captured:** 2026-12-07, keyless at $0 paid API spend, against a loopback fake endpoint ([captures/pi-1.5.0.json](captures/pi-1.5.0.json)). Each fact says how we know it: **measured** (from the capture), **source** (the pinned adapter or package config), or **counted run** (from committed benchmark results).

**Token counts on this page are local estimates.** They come from the `o200k_base` tokenizer (`gpt-tokenizer 4.1.0`) and a `chars/4` byte heuristic run locally, not from Anthropic or OpenAI. Providers render tools and message framing in their own formats, so provider `input_tokens` will differ. Do not compare these local counts one to one with the Anthropic `count_tokens` counts on other anatomy pages.

## The short version

- **Smallest static prompt and tool surface of any standalone coding harness tested.** On a 45-byte coding instruction, Pi sends 1,368 estimated tokens on Anthropic Messages (6,147 bytes) and 1,283 estimated tokens on OpenAI Responses (5,911 bytes). Using the same `si-01-marrow-agrisupply-site` prompt text in standalone coding mode (no `world-mcp` server attached), Pi sends 2,203 estimated tokens on Opus 5.5 and 2,118 on GPT-6.1 Sol (against 10,974 on standalone Gemini CLI). Do not compare this standalone total one to one against the five multi-user `si-01` captures on [README.md](README.md) (Codex, QM, Claude Code, OpenClaw, and Hermes Agent), which all connected the 15-tool `world-mcp` server; Pi's multi-user extension (`harnesses/pi/extension/world-mcp.ts`) registers all 15 world tools directly on the tool list (comparable to Harness Zero `zero-min`'s 2,882 tool tokens).
- **Four built-in tools, no clutter.** Pi registers `read`, `bash`, `edit`, and `write` (687 estimated tokens on OpenAI Responses; 747 on Anthropic Messages with a 43-token `__pi_deferred_placeholder__` under `anthropic-beta: inline-tools-2026-09-15`).
- **Static, cache-friendly prefix with zero side traffic.** The system prompt is 2,344 to 2,347 bytes with no timestamps, no bundled skill dump, and no deferred-tool directory. Anthropic requests place three `ephemeral` cache breakpoints; OpenAI Responses requests send a stable session `prompt_cache_key` and `store: false`. With offline flags set, Pi sends zero discovery or housekeeping calls.
- **Fastest harness on both models in `frontier-harness-2026-11`, and cheapest per solved task on GPT-6.1 Sol.** On Opus 5.5 it ranks 2 behind Claude Code: it costs about the same but solves fewer tasks. In that run, Pi was cheapest on cost per solved task on GPT-6.1 Sol ($0.23 [$0.17, $0.31], comparators 1.35x to 2.18x), showed no clear cost difference from Claude Code on Claude Opus 5.5 ($0.63 [$0.35, $0.99] vs $0.64, paired ratio 1.03x [0.85x, 1.34x]; its pass rate was 5.9 points lower [-10.8, -2.0], within the planned 15-point margin; figures as [corrected 2026-12-22](../corrections/2026-12-22/README.md)), and had the shortest median trial time on both models.

## First request (measured)

Summary record: [captures/pi-1.5.0.json](captures/pi-1.5.0.json). All token counts below are local `o200k_base` estimates (`chars/4` totals in parentheses).

### Same `si-01-marrow-agrisupply-site` user prompt (standalone coding config, no `world-mcp` server attached; 3,625-byte user message)

| Part | Opus 5.5 (Anthropic Messages) | GPT-6.1 Sol (OpenAI Responses) | What is in it |
|---|---:|---:|---|
| Whole request | 2,203 (2,401 `chars/4`) | 2,118 (2,323 `chars/4`) | 9,754 body bytes on Anthropic, 9,518 on OpenAI |
| System prompt | 542 (2,345 B) | 540 (2,344 B) | One static block: preamble (128 B / 26 tok), `<tools>` (275 B / 63 tok), `<rules>` (590 B / 124 tok), `<docs>` (1,300 B / 303 tok), `<cwd>` (49 B / 26 tok on `opus-si01`, 48 B / 24 tok on `sol-si01`) |
| Tool schemas | 747 (3,385 B) | 687 (3,158 B) | Four coding tools: `edit` (261 tok), `read` (193), `bash` (139), `write` (110). Anthropic adds `__pi_deferred_placeholder__` (43 tok) |
| Messages | 866 (3,744 B) | 860 (3,713 B) | One user message carrying the `si-01` prompt with zero wrapper text added by Pi |

### Coding baseline (45-byte instruction)

| Capture | Wire | Body bytes | Total tokens (`o200k_base`) | System | Tools | Messages |
|---|---|---:|---:|---:|---:|---:|
| `opus-coding` | Anthropic Messages | 6,147 | 1,368 | 540 | 747 | 33 |
| `sol-coding` | OpenAI Responses | 5,911 | 1,283 | 538 | 687 | 27 |

- **Anthropic Messages settings (measured):** `max_tokens: 128000`, `stream: true`, `thinking: {type: "adaptive", display: "summarized"}`, `output_config.effort: "high"` (coding) or `"medium"` (multi-user), header `anthropic-beta: inline-tools-2026-09-15`. Three `ephemeral` cache breakpoints sit on `system[0]`, `tools[3]` (`write`), and `messages[0].content[0]`.
- **OpenAI Responses settings (measured):** no top-level `instructions` field; the system prompt arrives in a `developer` input item and the four tools arrive in an `additional_tools` input item. Sends `max_output_tokens: 128000`, `stream: true`, `store: false`, `prompt_cache_key: <session-uuid>` (matching `session_id` and `x-client-request-id` headers), `reasoning: {effort: "high"|"medium", summary: "auto"}`, and `include: ["reasoning.encrypted_content"]`.
- **Side traffic (measured):** zero discovery requests, zero title calls, and zero background housekeeping calls when run with `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1`, and `PI_TELEMETRY=0` ([harnesses/pi/README.md](../../harnesses/pi/README.md)).

## Coding benchmark performance and cost profile (counted runs and anatomy)

Four measured engineering choices shape Pi's Terminal-Bench cost and wall-time profile across our counted runs (cheapest on GPT-6.1 Sol, no clear cost difference from Claude Code on Opus 5.5, and tied with Gemini CLI on Gemini 4 Carbon).

| Run and model | Pi cost per solved task [95% CI] | Pi pass rate [95% CI] | Pi median time | Matched comparators (cost per solved task, median time) |
|---|---|---|---|---|
| [frontier-harness-2026-11](../benchmarks/2026-11-07-frontier-harness/report.md), GPT-6.1 Sol (52 TB 2.1 tasks, 2 attempts) | **$0.23 [$0.17, $0.31]** | 80.4% [70.6%, 90.2%] | **220.5 s** | Codex $0.31* (1.35x, 279.2 s); Hermes $0.37* (1.65x, 438.5 s); OpenClaw $0.50* (2.18x, 325.6 s) |
| [frontier-harness-2026-11](../benchmarks/2026-11-07-frontier-harness/report.md), Opus 5.5 (52 TB 2.1 tasks, 2 attempts) | **$0.63 [$0.35, $0.99]** | 79.4% [69.6%, 88.2%] | **196.4 s** | Claude Code $0.64 (252.0 s); Hermes $0.88 (427.0 s); OpenClaw $0.89 (287.8 s) |
| [frontier-shootout-2026-11](../benchmarks/2026-11-16-frontier-shootout/README.md), Opus 5.5 (52 TB 2.1 tasks, 3 attempts) | **$0.55 [$0.33, $0.85]** | 80.1% [69.9%, 89.1%] | **198.0 s** | Claude Code $0.62 (246.0 s); Hermes $0.69 (474.0 s); QM $0.76 (216.0 s); OpenClaw $0.85 (306.0 s) |
| [frontier-shootout-2026-11](../benchmarks/2026-11-16-frontier-shootout/README.md), GPT-6.1 Sol (52 TB 2.1 tasks, 3 attempts) | **$0.21 [$0.16, $0.27]** | 85.3% [76.9%, 92.3%] | **210.0 s** | Hermes $0.41 (594.0 s) |
| [frontier-shootout-2026-11](../benchmarks/2026-11-16-frontier-shootout/README.md), Gemini 4 Carbon (52 TB 2.1 tasks, 3 attempts) | **$1.59 [$1.26, $2.02]** | 57.1% [45.5%, 68.6%] | 960.0 s | Gemini CLI $1.59 (948.0 s); Hermes $1.72 (1,224.0 s); OpenClaw $2.27 (1,038.0 s) |

*Corrected Sol figures after both the [2026-11-09 correction](../corrections/2026-11-09/README.md) (excluding unreturned-stream reservation charges) and the [2026-11-10 correction](../corrections/2026-11-10/README.md) (removing egress-timeout Hermes non-streamed charges). Gemini 4 Carbon figures above are token-priced at November 2026 list rates (doubling on 2026-12-01); metered cost including unreturned-stream reservation charges was **$1.90/solve on Pi vs $2.55/solve on Gemini CLI** ($2.31 on Hermes Agent, $3.53 on OpenClaw).

1. **A 1,225- to 1,287-token coding prefix vs 9,714 on standalone Gemini CLI.** Every multi-step coding run pays for its system prompt and tool schemas on every cache write and every cache read. On matched standalone coding captures (no `world-mcp` attached), Pi sends 1,225 (Sol) to 1,287 (Opus) system + tool estimated tokens (1,227 Sol / 1,289 Opus on `si-01`) against 9,714 (6,150 system + 3,564 tools) on Gemini CLI; multi-user captures with 15 `world-mcp` tools attached span 11,390 (Codex: 5,494 + 5,896) to 19,462 (Hermes Agent: 4,422 + 15,040) system + tool tokens on Anthropic/OpenAI tokenizers and are not directly comparable to standalone coding.
2. **Cache-stable framing on both wire formats.** Pi writes no clock timestamps into its system prompt, pins three `ephemeral` breakpoints on Anthropic Messages, and sends a deterministic `prompt_cache_key` on OpenAI Responses.
3. **No unused tool or subagent orchestration overhead.** Shipping four direct tools (`read`, `bash`, `edit`, `write`) eliminates multi-thousand-token orchestration descriptions (such as Codex's 3,677-token `exec` wrapper or Hermes's 15,040-token 24-tool catalog) and keeps median latency lower across matched Opus 5.5 and GPT-6.1 Sol runs (on Gemini 4 Carbon in `frontier-shootout-2026-11`, Gemini CLI was slightly faster at 948.0 s vs Pi's 960.0 s).
4. **Low `harness_error` rate without safety-stop signals across shootout runs.** Joining `trials.jsonl` with `safety_stops.trial_ids` in `frontier-shootout-2026-11` (which flags any trial where at least one request hit a safety stop, without proving terminal causation), Pi recorded 0 `harness_error` trials across 156 Opus trials (15 flagged safety-stop trials terminated as `completed` or `timeout`), 0 across 156 Sol trials (0 safety stops), and 1 `harness_error` trial with no recorded safety signal across 156 Carbon trials (17 flagged safety-stop trials, compared with 5 Carbon `harness_error` trials with no safety signal on Gemini CLI, and 0 without a safety signal on Hermes Agent [12/12 flagged] and OpenClaw [24/24 flagged]).

## Known limits and failure modes (source and counted runs)

- **CLI option-parsing trap without `--` (counted run, fixed in adapter):** Harbor's stock Pi wrapper placed the prompt before `--`, so the one Terminal-Bench instruction starting with `"- "` (`pytorch-model-recovery`) made Pi exit `Error: Unknown option: -` before any model request (2 lost trials on Opus and 2 on Sol in `frontier-harness-2026-11`). Both [harnesses/pi/adapter.sh](../../harnesses/pi/adapter.sh) and `FrontierPi` in [scripts/frontier-harbor/agents.py](../../scripts/frontier-harbor/agents.py) append `--` before the prompt.
- **No built-in memory, multi-user isolation, or gbrain integration (source):** Pi 1.5.0 stores one JSONL session per session ID and shares nothing across conversations. [harnesses/pi/adapter.sh](../../harnesses/pi/adapter.sh) rejects `HE_GBRAIN_MCP_URL` and `HE_GBRAIN_INSTALL` with exit 2. In multi-user mode, [harnesses/pi/extension/world-mcp.ts](../../harnesses/pi/extension/world-mcp.ts) registers MCP tools directly on the tool list rather than deferring them behind `tool_search`, so first-request tool tokens grow linearly with MCP server size.
- **Full rules-file pass-through helps frontier models but hurts small models (counted run):** In [rules-at-scale-2026-11](../benchmarks/2026-11-19-rules-at-scale/report.md), Pi sent `AGENTS.md` whole up to 160 KB without silent truncation. Opus 5.5 followed 97.2% of rules at 160 KB (vs 98.1% short), while `particle-1` dropped by 77.8 points [-91.7, -58.3] on middle rules and 83.3 points [-97.2, -63.9] on end rules at 160 KB.
- **Compatibility flags required for proxy and Harbor routes (source):** Harbor's custom Anthropic provider bypasses Pi's built-in model catalog, so [scripts/frontier-harbor/frontier_settings.py](../../scripts/frontier-harbor/frontier_settings.py) explicitly sets `compat.forceAdaptiveThinking: true` to restore adaptive thinking. Separately, when using Pi's built-in catalog via `modelOverrides` on the Anthropic and OpenAI routes, [harnesses/pi/config/models.anthropic.json](../../harnesses/pi/config/models.anthropic.json) and [harnesses/pi/config/models.openai.json](../../harnesses/pi/config/models.openai.json) (documented in [harnesses/pi/pin.json](../../harnesses/pi/pin.json)) set `compat.supportsMidConvoEffort: false` so effort stays in top-level request fields recorded by the metering proxy.

## Not measured

- **Retries, 30-call history growth, and gbrain registration:** only plain first-request captures (coding and `si-01`) were run for Pi; no multi-user token-waterfall run includes Pi yet.
- **Provider token counts:** no Anthropic `count_tokens` or OpenAI count call was made; all token counts are local `o200k_base` and `chars/4` estimates.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: QM is a project of Y Combinator, which Garry Tan runs.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Hermes.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

Disclosure: OpenAI is now the key benefactor of OpenClaw, and OpenClaw's creator, Peter Steinberger, works for OpenAI.
