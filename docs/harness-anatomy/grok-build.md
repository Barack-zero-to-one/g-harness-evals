# Grok Build: what it sends the model

**Pin:** `grok-1.0.106-linux-x86_64` (Apache-2.0, SHA-256 `73e6e0dcb737e85ead1f463073fae12662262493e4bbc4df5368042ae0bfa1cd`, 207,793,288 bytes, matching [scripts/frontier-harbor/pin.json](../../scripts/frontier-harbor/pin.json)), configured through Harbor's `FrontierGrokBuild` ([scripts/frontier-harbor/agents.py](../../scripts/frontier-harbor/agents.py)) and [scripts/frontier-harbor/frontier_settings.py](../../scripts/frontier-harbor/frontier_settings.py). **Captured:** 2026-12-10, keyless at $0 paid API spend, against a loopback fake xAI Responses endpoint ([captures/grok-build-1.0.106.json](captures/grok-build-1.0.106.json)). Each fact says how we know it: **measured** (from the wire capture), **source** (pinned adapter or config code), or **counted run** (from committed benchmark results).

**Token counts on this page are local estimates.** They come from `o200k_base` (`gpt-tokenizer 4.1.0`) and `chars/4` byte heuristics run locally, not from xAI. Do not compare them one to one with Anthropic `count_tokens` counts on other anatomy pages.

## The short version

- **Lean system prompt, heavy flat tool surface.** On a 45-byte coding instruction against `xai:grok-4.7`, Grok Build `1.0.106` sends 46,319 body bytes: about **10,692 estimated tokens** (`o200k_base`, 11,529 `chars/4`). Its system prompt is only **1,161 tokens** (5,188 bytes, second leanest after Pi's 542 tokens), while **25 flat tool schemas consume 8,860 tokens** (37,948 bytes, 82.9% of the turn-1 payload). On the standalone `si-01-marrow-agrisupply-site` prompt (no `world-mcp` server attached), turn 1 is **11,513 estimated tokens** (49,876 body bytes).
- **Non-coding media and feedback tools burn 37% of the tool budget in headless coding mode.** Even under `--single --always-approve --disable-web-search --no-memory`, Grok Build registers `reference_to_video` (1,238 tok, 5,051 B), `send_feedback` (883 tok, 3,723 B), `image_edit` (450 tok), `image_to_video` (363 tok), and `image_gen` (325 tok), totaling 3,259 tokens of non-coding schemas on every turn.
- **Two housekeeping side-calls fire on every headless run, and `grok-4.6` now reserves concurrently with turn 1.** First, the `grok-4.6` `session_title` call (`POST /v1/responses`, `model: "grok-4.6"`, `max_output_tokens: 1024`, forced `tool_choice: { type: "function", name: "session_title" }`, 216 tok on the short prompt / 1,038 tok on `si-01`) is still emitted in `1.0.106` and fires **in parallel with turn 1**. Because both `grok-4.7` and `grok-4.6` are xAI reasoning models with 500,000-token reasoning ceilings each (`XAI_REASONING_CEILING`), both worst-case reservations ($3.81 on `grok-4.7` + $3.01 on `grok-4.6` = $6.82 for this short-prompt payload) can sit in flight simultaneously at turn 1; with reservation waiting disabled, a lease below that combined peak (such as $5) can forward the first request (incurring charges) and fail the concurrent second request with HTTP 402, whereas with reservation waiting enabled the second call waits for the first to settle. Second, `1.0.106` emits a post-turn `turn-summary-<uuid>` call (`tools: 0`, 367 tok on the short prompt / 1,189 tok on `si-01`) on the cell model after the final assistant message.
- **Stateless encrypted reasoning replay verified 2/2.** Every main turn sends `store: false`, `include: ["reasoning.encrypted_content"]`, `reasoning: { effort: "high", summary: "concise" }`, `max_output_tokens: 128000`, `x-grok-conv-id`, and a stable UUID `prompt_cache_key`, and replays every `reasoning` item byte for byte before its paired `function_call`.
- **Counted shootout performance on Grok 4.7 (`frontier-shootout-2026-11`).** Grok Build `1.0.77` scored **67.6% [57.2%, 77.8%]** (102/150 scored, 45 timeouts = 28.8%, 3 harness errors, 3 `xai_403:refusal` safety stops) at **$2.66 [$1.92, $3.62]/solve** (**1.27x [1.03x, 1.56x]** paired cost ratio vs Pi's $2.08) and 15.6 min (936.0 s) median wall time, trailing Hermes Agent (69.2%, $2.28/solve) and costing more than Pi (66.0%, $2.08/solve, 0 harness errors).

## First request (measured)

Summary record: [captures/grok-build-1.0.106.json](captures/grok-build-1.0.106.json). Wire endpoint: `POST /v1/responses` on xAI, plus one startup `GET /` probe (and background `GET https://api.x.ai/v1/models` refreshes blocked by loopback `HTTPS_PROXY`).

### Main agent request across scenarios (`grok 1.0.106`)

| Capture | Body bytes | Total `o200k_base` (`chars/4`) | System prompt | Tool schemas (25 tools) | User messages | Side-calls on 2-tool run |
|---|---:|---:|---:|---:|---:|---|
| `grok-4.7` coding default (45 B prompt) | 46,319 | 10,692 (11,529) | 1,161 (5,188 B) | 8,860 (37,948 B) | 668 (2,941 B across 3 `user` msgs) | 1x `grok-4.6` `session_title` (216 tok) + 1x `grok-4.7` `turn-summary` (367 tok) |
| `grok-4.20-0309-reasoning` coding default (45 B prompt) | 46,342 | 10,697 (11,530) | 1,161 (5,188 B) | 8,865 (37,958 B) | 668 (2,938 B across 3 `user` msgs) | 1x `grok-4.6` `session_title` (216 tok) + 1x `grok-4.20` `turn-summary` (367 tok) |
| `grok-4.7` standalone `si-01` (3,625 B prompt, no `world-mcp`) | 49,876 | 11,513 (12,418) | 1,161 (5,188 B) | 8,859 (37,944 B) | 1,490 (6,502 B across 3 `user` msgs) | 1x `grok-4.6` `session_title` (1,038 tok) + 1x `grok-4.7` `turn-summary` (1,189 tok) |

Notice the message layout on turn 1: Grok Build sends one `system` message (5,186 B) followed by **three** `user` messages (2,265 B environment/workspace context, 555 B workspace/tooling context, and 117 B for the actual 45-byte task instruction), leaving `instructions` unset.

## Tool surface (measured)

Grok Build `1.0.106` sends 25 flat `function` tools on every agent turn (with `disable_web_search = true` in `config.toml`):

| Tool | Schema bytes | `o200k_base` tok | `chars/4` tok | Category |
|---|---:|---:|---:|---|
| `reference_to_video` | 5,051 | 1,238 | 1,263 | Media generation (non-coding) |
| `send_feedback` | 3,723 | 883 | 931 | Product feedback (non-coding) |
| `spawn_subagent` | 3,861 | 869 | 966 | Subagent orchestration |
| `workflow` | 3,048 | 700 | 762 | Multi-step workflow |
| `grep` | 2,160 | 531 | 540 | Code search |
| `scheduler_create` / `_delete` / `_list` | 2,614 | 596 | 655 | Cron / scheduler |
| `image_edit` / `image_to_video` / `image_gen` | 4,731 | 1,138 | 1,183 | Media generation (non-coding) |
| `run_terminal_command` | 1,821 | 416 | 456 | Shell execution |
| `monitor` | 1,852 | 414 | 463 | Background process monitor |
| Remaining 12 tools (`read_file`, `search_replace`, `write`, `list_dir`, `todo_write`, `ask_user_question`, plan mode, subagent I/O, `search_tool`, `use_tool`) | 9,087 | 2,075 | 2,268 | Core file editing, planning, and tool search |
| **Total (25 tools)** | **37,948** | **8,860** | **9,487** | Flat top-level tool array |

## Housekeeping traffic and reservation trap (measured)

Every headless `grok --single` invocation produces two unprompted side-calls in addition to the main agent turns:

1. **`session_title` on hardcoded `grok-4.6`:** sent to `POST /v1/responses` with `model: "grok-4.6"`, `max_output_tokens: 1024`, and forced `tool_choice: { type: "function", name: "session_title" }`. Because `frontier_settings.py` pins both the cell model and `grok-4.6` in `config.toml` and in the proxy slot allowlist, this housekeeping call stays metered and labelled rather than failing or leaking to unproxied `api.x.ai`. In `1.0.106`, it fires **concurrently with turn 1**: when the metering proxy enforces the 500,000-token `XAI_REASONING_CEILING` on both `grok-4.7` and `grok-4.6` simultaneously, peak combined in-flight reservation on turn 1 reaches **$6.82** ($3.81 on `grok-4.7` + $3.01 on `grok-4.6` for the measured short-prompt payload). With reservation waiting disabled, a lease below that combined peak (such as $5) can forward whichever request reserves first and incur charges while rejecting the concurrent second call with HTTP 402 (a partial-dispatch failure, not a zero-spend preflight); with reservation waiting enabled, the second call instead waits for the first to settle.
2. **`turn-summary-<uuid>` on the cell model:** emitted after the main agent emits its final text reply, using `prompt_cache_key: "turn-summary-<uuid>"`, `tools: []`, and `max_output_tokens: 128000`.

## Counted benchmark performance (counted run)

Source: [frontier-shootout-2026-11](../benchmarks/2026-11-16-frontier-shootout/README.md) (52 Terminal-Bench 2.1 dev tasks, 3 attempts per cell, Grok 4.7 direct on xAI, Grok Build pinned at `1.0.77`):

| Harness on Grok 4.7 | Pass rate [95% CI] | Passes / scored | Cost / solve [95% CI] | Paired ratio vs Pi [95% CI] | Median wall time | Timeouts | Harness errors | Safety stops (`xai_403:refusal`) |
|---|---|---:|---|---|---:|---:|---:|---:|
| **Pi 1.5.0** | 66.0% [54.8%, 76.6%] | 94 / 143 | $2.08 [$1.52, $2.81] | 1.00x (baseline) | 13.5 min (810.0 s) | 35 (22.4%) | 0 | 2 (1.3%) |
| **Grok Build 1.0.77** | 67.6% [57.2%, 77.8%] | 102 / 150 | $2.66 [$1.92, $3.62] | 1.27x [1.03x, 1.56x] | 15.6 min (936.0 s) | 45 (28.8%) | 3 | 3 (1.9%) |
| **Hermes Agent v0.23.1** | 69.2% [59.0%, 78.8%] | 107 / 153 | $2.28 [$1.69, $3.05] | 1.10x [0.88x, 1.37x] | 17.7 min (1,062.0 s) | 35 (22.4%) | 2 | 4 (2.6%) |
| **OpenClaw 2026.10.6** | 62.8% [51.9%, 73.7%] | 93 / 147 | $3.75 [$2.65, $5.22] | 1.80x [1.37x, 2.36x] | 15.9 min (954.0 s) | 26 (16.7%) | 4 | 2 (1.3%) |

Grok Build `1.0.77` was +1.6 pts above the 3-harness neutral pooled average (66.0%) while costing 1.27x [1.03x, 1.56x] Pi per solve and hitting the highest timeout rate on Grok 4.7 (28.8%).

Corrected 2026-12-23: six Hermes and OpenClaw tries that had received the answer key now count as fails. First published: Hermes 70.5% at $2.23, OpenClaw 65.4% at $3.59, pooled average 67.3%. [Correction](../corrections/2026-12-23-answer-keys/README.md).

## First-class runner support (source)

- **Pricing ([runner/pricing/prices-2026-12-10.json](../../runner/pricing/prices-2026-12-10.json)):** `xai:grok-4.20-0309-reasoning`, `xai:grok-4.20-0309-non-reasoning`, and `openrouter:x-ai/grok-4.20` ($1.25 input / $2.50 output / $0.20 cached input; long-context `>=200k` $2.50 / $5.00 / $0.40) added alongside `xai:grok-4.7` and `xai:grok-4.6`.
- **Ledger ([runner/ledger/budget-ledger.ts](../../runner/ledger/budget-ledger.ts)):** `XAI_REASONING_CEILING` covers `grok-4.20-0309-reasoning` (1,000,000 tokens) and `grok-4.20-0309-non-reasoning` (0 tokens).
- **Harbor & quick-eval:** [scripts/frontier-harbor/pin.json](../../scripts/frontier-harbor/pin.json) pins `grok-build` `1.0.106` and `xai:grok-4.20-0309-reasoning`; [scripts/quick-eval/](../../scripts/quick-eval/) supports `--model xai:grok-4.7` and `--model xai:grok-4.20-0309-reasoning` through the fail-closed metering proxy.

## Disclosures

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Hermes.

Disclosure: OpenAI is now the key benefactor of OpenClaw, and OpenClaw's creator, Peter Steinberger, works for OpenAI. OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
