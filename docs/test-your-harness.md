# Test Your Own Harness in 5 Minutes

- **Start keyless in 30 seconds.** Run `--list`, `--dry-run`, and `--mock` to test the full local metering proxy, SQLite budget ledger, deterministic graders, and scorecard generator with no API key.
- **Wrap any agent harness in 10 lines.** Point your CLI binary, custom agent loop, `CLAUDE.md` rules, or MCP setup at the local proxy URLs and task workspace variables to verify wiring, metering, cache reuse, context-cap discipline, and structured grading locally.
- **Treat local quick-eval as a contract-smoke check, not a sealed benchmark.** Local quick-eval stages lightweight stub fixtures (not full container repositories) alongside our pinned full-benchmark reference baselines. Publishable apples-to-apples comparisons still need full container replication ([docs/replicate.md](replicate.md)) and sealed held-out sets ([docs/methodology.md](methodology.md), [docs/sealed-custody.md](sealed-custody.md)).

## 1. Try it in 30 seconds (no API key)

Clone the repository and install dependencies with Bun:

```bash
bun install
```

List the 10 public, non-saturated tasks in the Harness Sanity Pack, their pinned baseline pass rates, and the estimated live run cost:

```bash
bun run quick-eval --list
```

Run the keyless preflight check (`--dry-run`). This verifies every task manifest on disk, checks your adapter command, runs the repo's planted-mutation gate self-test (`scripts/eval-rigor/selftest.ts`), checks workspace git and UTC clock hygiene (`scripts/sandbox-hygiene/check-sandbox.ts`), and prints a cost projection:

```bash
bun run quick-eval --adapter mock --dry-run --cap 5
```

Run a full end-to-end local simulation (`--mock`). Requests flow through the real local HTTP metering proxy (`runner/proxy/metering-proxy.ts`) and real SQLite budget ledger (`runner/ledger/budget-ledger.ts`) against a deterministic loopback upstream server, then write `scorecard.md` and `scorecard.json`:

```bash
bun run quick-eval --adapter mock --mock --cap 5
```

Filter to a single dimension whenever you want a tighter loop:

```bash
bun run quick-eval --adapter mock --suite coding --mock --cap 2
bun run quick-eval --adapter mock --suite memory --mock --cap 2
bun run quick-eval --adapter mock --suite context --mock --cap 2
bun run quick-eval --adapter mock --suite review --mock --cap 2
```

## 2. What is in the 10-task Public Sanity Pack

Every task in [scripts/quick-eval/pack.ts](../scripts/quick-eval/pack.ts) comes from a committed public split or public benchmark list in this repository. Sealed held-out tasks are never included.

| Dimension | Tasks | Source Benchmark | What it checks |
|---|---:|---|---|
| Coding / CLI execution | 4 | [2026-11-16-frontier-shootout](benchmarks/2026-11-16-frontier-shootout/README.md) (Terminal-Bench 2.1 + SWE-rebench) | Non-ceiling shell iteration and bug fixing (`feal-differential-cryptanalysis`, `video-processing`, `install-windows-3.11`, `HKUDS__nanobot-4129`) |
| Returning-to-project memory | 2 | [2026-12-return-to-project](benchmarks/2026-12-return-to-project/report.md) (`return-v1` public `dev`) | Avoiding known traps, following reversed decisions, and keeping promises after a multi-day break (`rt-01`, `rt-05`) |
| 64K context pressure | 2 | [2026-11-30-context-folding](benchmarks/2026-11-30-context-folding/report.md) | Tool-output discipline and compaction under a strict 64,000-token input cap (`nesquena__hermes-webui-3069`, `marimo-team__marimo-9754`) |
| Real-bug code review | 2 | [2026-12-review-proven-bugs](benchmarks/2026-12-review-proven-bugs/report.md) | Catching proven public PR bugs that plain review missed (`firecrawl/firecrawl-mcp-server#459`, `prowler-cloud/prowler#12680`) |

## 3. Wrap your own harness in a 10-line adapter

`quick-eval` isolates each task into its own workspace and passes a clean environment to your adapter command. It works with any agent binary, shell script, `CLAUDE.md` configuration, or MCP server setup.

### Environment variables passed to your adapter

| Variable | Meaning |
|---|---|
| `QUICK_EVAL_WORKSPACE` | Clean git workspace directory for the current task |
| `QUICK_EVAL_PROMPT_FILE` | Path to `prompt.md` with the task instructions |
| `QUICK_EVAL_TASK_FILE` | Path to `task.json` with task metadata (`id`, `category`, `gradingMode`) |
| `QUICK_EVAL_OUTPUT_FILE` | Path where review adapters write structured findings JSON (`{ "findings": [...] }`) |
| `QUICK_EVAL_MODEL` / `QUICK_EVAL_MODEL_ID` | Canonical model ID (default: `anthropic:claude-opus-5-6`) and provider-stripped ID (`claude-opus-5-6`, also exported as `ANTHROPIC_MODEL` / `OPENAI_MODEL` / `GEMINI_MODEL`) |
| `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `GEMINI_BASE_URL` | Per-task local metering proxy endpoints |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` | Random per-task slot token (never your real provider key) |
| `TZ` | Pinned to `UTC` |

### Example 10-line wrapper script

Save this as `my-harness-adapter.sh` and run `chmod +x my-harness-adapter.sh`:

```bash
#!/usr/bin/env bash
set -euo pipefail

cd "$QUICK_EVAL_WORKSPACE"
PROMPT="$(cat "$QUICK_EVAL_PROMPT_FILE")"

# Swap this line for your harness binary, CLAUDE.md wrapper, or MCP-enabled runner.
# Because ANTHROPIC_BASE_URL / OPENAI_BASE_URL / GEMINI_BASE_URL and the model env
# variables are already set, all provider traffic routes through the local metering proxy.
claude --model "$QUICK_EVAL_MODEL_ID" --print "$PROMPT"
```

First test your wrapper with keyless preflight, then run a capped live benchmark:

```bash
bun run quick-eval --adapter ./my-harness-adapter.sh --dry-run --cap 10
ANTHROPIC_API_KEY=... bun run quick-eval --adapter ./my-harness-adapter.sh --suite coding --cap 10
```

You can also pass inline commands or placeholders (`{workspace}`, `{prompt}`, `{task}`, `{out}`):

```bash
bun run quick-eval --adapter "python3 ./my_agent.py --dir {workspace} --prompt {prompt}" --cap 15
```

Invocation details:

- **Direct commands** (such as `./my-harness-adapter.sh` or `python3 ./my_agent.py`) resolve relative paths against your current directory, execute inside the staged task workspace, and receive `--workspace`, `--prompt`, `--task`, and `--out` flags in addition to the `QUICK_EVAL_*` environment variables.
- **Shell commands** (commands using `{workspace}` placeholders, pipes, `&&`, or `VAR=val` prefixes) pre-resolve relative `./` script paths against your current directory and run via `sh -c` inside the staged task workspace so agent CLIs never edit your host checkout or auto-load its `.env` without leaking your host directory path into the adapter environment.

### How grading works

`quick-eval` grades world state, what `solution.ts` returns, structured review locations, and metering proxy logs. It never grades free-form chat text alone:

- **Coding tasks** run `solution.ts` through a check with a randomized pass sentinel. When Docker is running, the check runs in a throwaway container with no network and only the task workspace mounted (the first run downloads an image of about 75 MB). Without Docker it runs on your machine, and quick-eval prints a line saying so. Memory and 64K context tasks are checked the same way.
- **Memory tasks** verify four state checks (fix applied, trap avoided, reversed decision followed, and teammate promise saved).
- **64K context tasks** verify the workspace check, require at least one accounted proxy request, and reject any trial whose metering proxy log shows a request over 64,000 input tokens.
- **Code review tasks** verify structured-finding JSON wiring from `$QUICK_EVAL_OUTPUT_FILE` (or `findings.json` in the workspace) against the proven bug location (capped at 25 findings and at most 40 lines per finding to reject blanket ranges). Local review workspaces stage PR metadata only (no repository diff or graded line ranges); full diff-based review grading requires the repository review runner.

Note on local fixtures vs full containers: local `quick-eval` stages lightweight stub fixtures in an isolated temporary directory outside this repository so you can test harness wiring, metering, cache behavior, context-cap enforcement, and structured grading without building Docker images. Local pass rates on stub fixtures are NOT comparable to full container benchmark pass rates; to reproduce full container-backed trials, see [docs/replicate.md](replicate.md).

## 4. How local metering and hard `--cap` protect your wallet

`quick-eval` refuses uncapped runs by default. Passing no `--cap`, `--cap 0`, or a negative value exits immediately with status `2`.

Every run opens a fresh SQLite WAL lease in `<out>/budget/ledger.sqlite` through [runner/ledger/budget-ledger.ts](../runner/ledger/budget-ledger.ts) and starts [runner/proxy/metering-proxy.ts](../runner/proxy/metering-proxy.ts) on loopback (`127.0.0.1`):

1. **Real keys are scrubbed from the adapter child environment.** Only the local proxy reads your provider API key; your adapter subprocess receives a random per-task slot token that works only while that task is active. (This is process-level environment isolation for your own local harness, not an OS container boundary against same-user `/proc` inspection.)
2. **Worst-case pre-reservation and hosted-tool refusal.** Before forwarding any model call, the proxy reserves worst-case cost from a bounded input-token estimate (`boundedInputTokens`: encrypted thinking signatures at 1 token per 4 base64 bytes, the rest at max(o200k_base, cl100k_base) × 1.35 plus cross-tokenizer, image and rerank floors) and `--max-output-tokens` (default `128000` in live mode to match repo harness shards and real CLI harnesses like Claude Code/Hermes, or `4096` in `--mock` mode), refuses provider-hosted web search/fetch tools (`HE-PROXY-006`) so unmetered tool fees cannot bypass `--cap`, and settles to provider-reported token usage after the response returns. Supported quick-eval providers are `anthropic`, `openai`, and `google`. (Note: keep OpenAI Chat Completions requests at `n=1`, since `runner/proxy/metering-proxy.ts` reserves output tokens for one choice.)
3. **Fail-closed HTTP 402 stop and exit codes.** If a reservation would cross `--cap`, the proxy refuses the request with HTTP `402` without calling the provider. `quick-eval` stops immediately, reconciles the ledger, writes your scorecard, and exits with code `3`. Exit code `0` requires verified ledger reconciliation with zero undrained requests; reconciliation failures exit `1`, invalid flags or non-empty `--out` paths exit `2`, and `SIGINT`/`SIGTERM` terminate the active adapter process group and exit `130`/`143`.

You can test the hard cap locally with zero spend using the built-in `mock-overspend` adapter:

```bash
bun run quick-eval --adapter mock-overspend --mock --cap 0.15
```

## 5. How to read the scorecard

Each run writes `<out>/scorecard.md` and `<out>/scorecard.json` (default output path: a private `0700` per-run folder created with `mkdtemp` under your system temporary directory, outside this repository). Passing a non-empty `--out` directory is refused so prior artifacts are never overwritten or leaked across runs.

Look at four numbers together:

- **Local smoke pass rate with 95% confidence interval (`n`):** Verifies your adapter completes the contract across all 4 dimensions. With 10 tasks (or 2 to 4 per dimension), Wilson 95% intervals are wide.
- **Full-benchmark reference columns (non-comparable):** Shown side-by-side as reference anchors from our committed full-container reports so you can see how hard each underlying benchmark is and plan budgets. Do not subtract local stub pass rates from full container baselines.
- **Cache-hit rate:** Computed from proxy-recorded `cached_tokens` across all forwarded requests. A low cache-hit rate on multi-turn tasks usually means your harness is breaking prompt prefixes between turns.
- **Ledger reconciliation:** Confirms `ledgerVerified: true`, `withinCap: true`, and `reconcileDeltaUsd` matching the proxy usage log against the SQLite ledger.

### Honest caveat

Local `quick-eval` is a fast contract-smoke check on lightweight public fixtures, not a sealed or container-backed confirmation. Public tasks can appear in training data, stub fixtures are much simpler than full Docker repositories, and small sample sizes carry wide intervals.

Use `quick-eval` to debug adapter wiring, catch prompt-cache drops, verify timeout and spend-cap enforcement, and test 64K context discipline before paying for a full run. For publishable harness claims, run full container replication ([docs/replicate.md](replicate.md)) under the preregistered, sealed held-out workflow in [docs/methodology.md](methodology.md) and [docs/sealed-custody.md](sealed-custody.md).
