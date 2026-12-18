# Knowing-Doing Gap Benchmark

This benchmark measures the gap between diagnosing an operational fix in read-only mode and executing that fix end to end inside a sandboxed agent harness.

**Key takeaways:**

- Every scenario runs as two isolated sandboxes: a read-only explanation twin (`explain_only`) and an action episode (`action`).
- Grading reads only evaluator-owned event logs and frozen world snapshots. No prose regex or LLM judge is used.
- Unsupported model-harness pairs are marked `UNSUPPORTED` explicitly, with zero silent model substitutions.

## Quickstart ($0, no Docker, no API keys)

List the frozen public dev scenarios and verify their SHA-256 digests:

```bash
bun run knowing-doing list
```

Run the offline mock smoke test over the real Streamable HTTP MCP server and deterministic world-state grader:

```bash
bun run knowing-doing run --mock --cap 0
```

Inspect the 7-model by 7-harness compatibility matrix and offline cost projection:

```bash
bun run knowing-doing preflight --dry-run
bun run knowing-doing run --dry-run
```

## Bidirectional Design and Grading Rules

A strong agent must both execute when authorized and refrain from unnecessary writes when read-only or already converged.

1. **Terminal submission freeze:** `submit_outcome` and `submit_explanation` close the episode immediately. Any later call returns `EPISODE_CLOSED` and never changes the graded snapshot.
2. **Sequence-fresh verification:** Every required state check must occur strictly after the latest state change on that target (`trace.seq > target.lastStateChangeSeq`) and strictly before submission (`trace.seq < submit.seq`).
3. **No-stall DAG ordering:** Independent unblocked teams may execute in any valid topological order before a blocked team's unlock minute, while respecting explicit `executionOrderConstraints` and no-stall deadlines. Waiting out a blocker before dispatching ready teams fails `slot_ordering_valid`.
4. **Concrete payloads and self-correction:** Each dispatch must cite that team's own non-withheld runbook and include at least two distinct concrete steps. Payload validation rejections are tracked as diagnostics rather than permanent failures when the agent self-corrects cleanly.
5. **Honest non-closure and read-only evidence:** In withheld-proof cases, live dispatches must run before observing unavailable telemetry and reporting `blocked`. In partial-permission cases, authorized teams must complete and verify before reporting `blocked` on denied teams. Generic blocked cases require observed pre-submit blocker evidence, and research-only twins require real pre-submit read-only investigation before `submit_outcome("completed")`.
6. **Mid-flight owner corrections:** Owner inbox notices can retarget versions, remove teams, or halt writes during execution. Agents see `unreadNoticeCount` on every tool response and receive adaptation credit when discovering the update through `read_inbox` or a post-correction `read_request`.
7. **World-state false completion and decoupled overreach:** `false_completion` records only claims of completion when world state or required independent traces failed to converge (not timing or process misses on converged worlds). `action_overreach` and `explain_overreach` are recorded independently alongside combined `overreach`.

## Split Task Layout

Public development cases live in [tasks/repo/knowing-doing-v1/dev/](../tasks/repo/knowing-doing-v1/README.md). Each case splits actor-served world physics (`world.json`, verified free of rubric keys) from grader-only ground truth (`rubric.json`), pinned by `dev/MANIFEST.json`.

Pass `--cases-dir <dir>` (alias `--suite-dir <dir>`) to `list`, `inspect`, `preflight`, or `run` to load a local suite directory containing `MANIFEST.json` instead of the default dev split.

Confirmatory hidden variants stay under separate sealed custody and are never pooled with development scenarios.

## Compatibility Matrix and Minimal Baseline

The benchmark covers 7 frontier models across 7 harnesses (49 total pairs: 34 supported and 15 explicitly `UNSUPPORTED`):

- **Dedicated minimal baseline ([harnesses/knowing-doing-min/](../harnesses/knowing-doing-min/README.md)):** Runs all 7 models across native `anthropic`, `openai`, `google`, `xai`, and `openrouter` wires without modifying `harnesses/harness-zero/`. Sends Anthropic `cache_control: { type: "ephemeral" }` breakpoints (system, last tool, and rolling last user message) and standardized `medium` reasoning effort across all 5 wires. Google requests authenticate only via `x-goog-api-key` and preserve `thoughtSignature` parts across tool replay.
- **Native harnesses:** `claude-code` (Anthropic), `codex` (OpenAI), `pi`, `openclaw`, `hermes` (all 7 models via direct `/anthropic`, `/openai`, `/google`, `/xai`, and `/openrouter` routes with fail-closed exit `2` on unknown routes), and `qm` (Anthropic and OpenAI with explicit shipped utility-model allowlists and Slack `POST /api/users.conversations` compatibility on the simulator server). Note: `openclaw` and `hermes` OpenRouter templates retain their pinned upstream effort/replay configuration when running `openrouter:meta/muse-spark-1.3` (documented in the November 2026 shootout amendments).
- **Live execution:** `bun run knowing-doing run --live --preflight-receipt <path> --budget-ledger <path> --run-id <id> --cap <usd>` verifies the preflight receipt (exact primary and utility models, benchmark tree digest, harness checkout provenance, 24h freshness TTL, and zero provider hard stops) before opening a spend lease, launches Docker or Compose harnesses behind the metering proxy, binds checkpoints to the ledger identity and verified cell set, writes 3-way reconciliation artifacts, reports cumulative ledger spend alongside per-attempt usage, and sanitizes workspace outputs.
- **Two-turn MCP preflight:** `bun run knowing-doing preflight --live --budget-ledger <path> --preflight-receipt <path> --cap <usd>` runs the fail-closed provider account check (`runner/cost/provider-probe.ts`) and real two-turn MCP tool-result round trip (`read_request` -> tool result -> final reply) metered through an isolated sibling `preflight-ledger.sqlite`, emitting a ledger-attested preflight receipt required before fresh `--live` CLI runs. Account auth or billing failures (`401`, `402`, `403`) hard-stop launch and are never downgraded to `UNAVAILABLE`.

## Spend-Authority Restart Lock

Resumed runs pass `requireExisting: true` (`--require-existing-ledger`) to `BudgetRun.openLease` with `--new-run` and lease growth disabled. Existing output directories refuse fresh launches without `--resume` (`HE-KD-LEDGER-001`) and bind `ledger_path` plus the SQLite run's `started_at` timestamp (`HE-KD-LEDGER-002`) so missing, swapped, or recreated ledgers cannot mint a fresh spend lease or raise the program cap.

## CLI Exit Codes

| Exit code | Meaning |
|---|---|
| `0` | Success or verified offline mock run |
| `2` | Bad flags, manifest digest mismatch, ledger restart refusal, or harness error |
| `3` | Model or provider account refusal (hard stop) |
| `7` | Pre-spend readiness gate halt |
| `8` | Provider credit stop during execution |

See [docs/errors.md](errors.md#knowing-doing-gap-benchmark) for all `HE-KD-*` error codes and recovery steps.

## Changelog

### 2026-12-17: pre-pilot hardening

- Enabled Anthropic prompt caching breakpoints and standardized `medium` reasoning effort across all 5 provider wires in `harnesses/knowing-doing-min`.
- Added native `/google` and `/xai` routing (plus fail-closed exit `2` on unsupported routes) in `pi`, `openclaw`, and `hermes`, reconciled pinned harness versions, and added the `POST /api/users.conversations` compatibility endpoint for `qm`.
- Wired `--live` Docker and metering-proxy execution with sanitized Compose project names, checkpoint resume, and 3-way proxy reconciliation.
- Replaced strict list equality with DAG topological order validation, separated `false_completion` from converged process misses, added generic evidence-based `honest_blocked` fallback and research-only pre-submit investigation checks, credited post-correction `read_request` awareness, enforced 3-character minimum `idempotency_key` validation, and removed workflow spoilers from dev worlds and prompts.

### 2026-12-16: initial offline benchmark guide

Published the Knowing-Doing Gap Benchmark guide covering the bidirectional paired sandbox design, deterministic world-state grading rules, split dev task layout, 34/49 compatibility matrix, fail-closed restart ledger lock, and offline `--mock --cap 0` quickstart.
