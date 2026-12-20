# Harness 2x2 Economics Offline Grader & Frozen Budget Protocol

Deterministic, zero-LLM offline grading, headroom preflight, restart-safe budget enforcement, and Intent-to-Treat (ITT) cost-per-verified-solve aggregation for a matched 2 frontier models x 2 interfaces factorial on unsaturated coding-gym cases.

## Hard Lock Status

- `PAID_RUNS_HELD = true` in [types.ts](types.ts).
- All live external provider calls and cloud VM dispatches are refused with `HE-ECON2X2-HELD-001` while the lock is active.

## Matched 2x2 Design

- **Frontier models:** `google/gemini-4-neon` and `anthropic/claude-opus-5-5` (pricing pinned in [prices-2026-12-11.json](../../../runner/pricing/prices-2026-12-11.json); zero smaller substitutes).
- **Effort wire parity:** Gemini REST `generationConfig.thinkingConfig.thinkingLevel` accepts `minimal | low | medium | high` ([effort.ts](../../../runner/proxy/effort.ts)), so `xhigh` maps to native wire `high` on Gemini 4 Neon and `xhigh` (or wire-matched `high`) on Claude Opus 5.5. Both `requested_effort` and `wire_effort` are recorded per trial.
- **Unconfounded primary interface pair:** `pi-direct` ([harnesses/pi/pin.json](../../../harnesses/pi/pin.json), minimal 4-tool loop, zero housekeeping calls) vs `pi-review-loop` ([scripts/ideal-harness/extension.ts](../../ideal-harness/extension.ts), structured `lean_review` + folding + verification hooks on the same native Pi 1.5.0 wire transports).
- **Cross-harness alternative:** `pi-direct` vs `openclaw-workspace` ([harnesses/openclaw/pin.json](../../../harnesses/openclaw/pin.json), native Anthropic and Google providers, with shipped Anthropic housekeeping metered in full).
- **Excluded / caveated adapters:** `qm` currently supports `anthropic`, `openai`, `openrouter`, and `particle` only (`HE-QM-001` refuses native `google:*`; see [qm_harbor.py](../../frontier-harbor/qm_harbor.py)); `hermes` strips Anthropic thinking signatures behind a local metering proxy ([frontier_settings.py](../../frontier-harbor/frontier_settings.py)); single-vendor harnesses (`claude-code`, `codex`, `cursor`, `gemini-cli`) cannot run both frontier models natively.

## CLI Commands (Zero Live API Calls)

```bash
# Run full synthetic gold 2x2, determinism check, zero-solve edge, local oracle, and NC-1..NC-8
bun scripts/evals/harness-2x2-economics/cli.ts selftest

# Validate an unsaturated Gym case manifest (rejects baseline_pass_rate >= 0.80)
bun scripts/evals/harness-2x2-economics/cli.ts validate-manifest --manifest <manifest.json>

# Grade trial artifacts deterministically and compute ITT cost per verified solve
bun scripts/evals/harness-2x2-economics/cli.ts grade --manifest <manifest.json> --plan <plan.json> --trials <trials.jsonl>

# Print verified adapter capability matrix
bun scripts/evals/harness-2x2-economics/cli.ts adapters

# Confirm live dispatch hard-refuses while PAID_RUNS_HELD=true
bun scripts/evals/harness-2x2-economics/cli.ts dispatch --live --model anthropic/claude-opus-5-5
```

## Contract & Modules

- [gym-case-interface.v1.json](gym-case-interface.v1.json): JSON Schema (Draft 2020-12) for unsaturated Gym case manifests.
- [types.ts](types.ts): `PAID_RUNS_HELD` lock, frontier model specs, verified repo adapter matrix, and telemetry contracts.
- [schema-validator.ts](schema-validator.ts): Manifest schema, unsaturated headroom preflight (`< 0.80`), and 2x2 factorial balance validation.
- [budget-enforcer.ts](budget-enforcer.ts): Hard paid-run lock and restart-safe SQLite budget accounting built on [budget-ledger.ts](../../../runner/ledger/budget-ledger.ts).
- [grader.ts](grader.ts): Deterministic zero-LLM oracle grading, anti-tamper protected-path checks, exposure verification, and spend/retry/review reconciliation.
- [aggregator.ts](aggregator.ts): Anti-survivorship completeness checks, ITT cost per verified solve (`list_usd` and `charged_usd`), paired cluster-bootstrap 95% CIs built on [paired.ts](../../../runner/stats/paired.ts) and [frontier.ts](../../../runner/stats/frontier.ts), and canonical `report_sha256`.
- [fixtures.ts](fixtures.ts): Synthetic gold 2x2 run and adversarial negative controls `NC-1` through `NC-8`.
