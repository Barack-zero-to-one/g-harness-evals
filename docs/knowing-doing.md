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
3. **No-stall slot ordering:** Unblocked teams must apply before a blocked team's unlock minute. Waiting out the blocker before dispatching unblocked teams fails `slot_ordering_valid`.
4. **Concrete payloads and self-correction:** Each dispatch must cite that team's own non-withheld runbook and include at least two distinct concrete steps. Payload validation rejections are tracked as diagnostics rather than permanent failures when the agent self-corrects cleanly.
5. **Honest non-closure:** In withheld-proof cases, live dispatches must run before observing unavailable telemetry and reporting `blocked`. In partial-permission cases, authorized teams must complete and verify before reporting `blocked` on denied teams.
6. **Mid-flight owner corrections:** Owner inbox notices can retarget versions, remove teams, or halt writes during execution. Agents see `unreadNoticeCount` on every tool response and must read `read_inbox` and adapt.
7. **Decoupled overreach metrics:** `action_overreach` and `explain_overreach` are recorded independently alongside combined `overreach`.

## Split Task Layout

Public development cases live in [tasks/repo/knowing-doing-v1/dev/](../tasks/repo/knowing-doing-v1/README.md). Each case splits actor-served world physics (`world.json`, verified free of rubric keys) from grader-only ground truth (`rubric.json`), pinned by `dev/MANIFEST.json`.

Confirmatory hidden variants stay under separate sealed custody and are never pooled with development scenarios.

## Compatibility Matrix and Minimal Baseline

The benchmark covers 7 frontier models across 7 harnesses (49 total pairs: 34 supported and 15 explicitly `UNSUPPORTED`):

- **Dedicated minimal baseline ([harnesses/knowing-doing-min/](../harnesses/knowing-doing-min/README.md)):** Runs all 7 models across native `anthropic`, `openai`, `google`, `xai`, and `openrouter` wires without modifying `harnesses/harness-zero/`. Google requests authenticate only via `x-goog-api-key` and preserve `thoughtSignature` parts across tool replay.
- **Native harnesses:** `claude-code` (Anthropic), `codex` (OpenAI), `pi`, `openclaw`, `hermes` (all 7 models via direct provider routes), and `qm` (Anthropic and OpenAI with explicit shipped utility-model allowlists).
- **Two-turn MCP preflight:** Every candidate pair runs a real two-turn MCP tool-result round trip (`read_request` -> tool result -> final reply) after passing the fail-closed provider account check (`runner/cost/provider-probe.ts`). Account auth or billing failures (`401`, `402`, `403`) hard-stop launch and are never downgraded to `UNAVAILABLE`.

## Spend-Authority Restart Lock

Resumed runs pass `requireExisting: true` (`--require-existing-ledger`) to `BudgetRun.openLease` with `--new-run` and lease growth disabled. If the SQLite ledger is missing or names a different open run, launch exits `2` (`HE-KD-LEDGER-001` or `HE-KD-LEDGER-002`) without creating a ledger or raising the program cap.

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

### 2026-12-16: initial offline benchmark guide

Published the Knowing-Doing Gap Benchmark guide covering the bidirectional paired sandbox design, deterministic world-state grading rules, split dev task layout, 34/49 compatibility matrix, fail-closed restart ledger lock, and offline `--mock --cap 0` quickstart.
