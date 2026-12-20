# Harness 2x2 Economics Offline Grader & Frozen Budget Protocol (v1.1)

Deterministic, zero-LLM offline grading, headroom preflight, clean-control restraint grading, restart-safe budget enforcement, and Intent-to-Treat (ITT) cost-per-verified-solve aggregation for a matched 2 frontier models x 2 interfaces factorial on unsaturated coding-gym cases.

## Hard Lock Status

- `PAID_RUNS_HELD = true` in [types.ts](types.ts).
- All live external provider calls and cloud VM dispatches are refused with `HE-ECON2X2-HELD-001` while the lock is active.

## Matched 2x2 Design (v1.1 Locked Defaults)

- **Frontier models:** `google/gemini-4-neon` and `anthropic/claude-opus-5-5` (pricing pinned in [prices-2026-12-11.json](../../../runner/pricing/prices-2026-12-11.json); zero smaller substitutes).
- **Effort mode (primary locked):** Wire-matched `high` (`wire_effort = "high"` on both `google/gemini-4-neon` and `anthropic/claude-opus-5-5`, holding effective reasoning effort strictly constant across all 4 cells under `require_cross_model_wire_effort_parity = true`). Both `requested_effort` and `wire_effort` are recorded separately per trial. Platform-tier `xhigh` Opus (`wire_effort = "xhigh"`) paired with Neon max native `high` (`require_cross_model_wire_effort_parity = false`, still enforcing identical effort within each model's interface pair) is supported as an explicitly labeled secondary slice.
- **Primary interface pair (locked):** `pi-direct` ([harnesses/pi/pin.json](../../../harnesses/pi/pin.json), minimal 4-tool loop, zero housekeeping calls) vs `pi-review-loop` ([scripts/ideal-harness/extension.ts](../../ideal-harness/extension.ts), structured `lean_review` + folding + verification hooks on identical native Pi 1.5.0 wire transports).
- **Secondary cross-harness option:** `pi-direct` vs `openclaw-workspace` ([harnesses/openclaw/pin.json](../../../harnesses/openclaw/pin.json), native Anthropic and Google providers, with shipped Anthropic housekeeping metered in full).
- **Excluded / caveated adapters:** `qm` currently supports `anthropic`, `openai`, `openrouter`, and `particle` only (`HE-QM-001` refuses native `google:*`; see [qm_harbor.py](../../frontier-harbor/qm_harbor.py)); `hermes` strips Anthropic thinking signatures behind a local metering proxy ([frontier_settings.py](../../frontier-harbor/frontier_settings.py)); single-vendor harnesses (`claude-code`, `codex`, `cursor`, `gemini-cli`) cannot run both frontier models natively.
- **Billing-route separation:** Never mix native provider pricing routes and third-party proxy/router billing routes within a matched 2x2 cell or compare unnormalized routes silently.

## Gym Case Contract v1.1 Highlights

- `oracle_cmd`: strictly `string[]` argv array ONLY (no shell strings; prevents quoting drift).
- `oracle_sha256`: sorted canonical file-tree SHA-256 over all files matched by `protected_oracle_paths` (`computeProtectedOracleTreeSha256`).
- `case_kind`: required `"defect" | "clean_control"`:
  - `defect`: requires `baseline_pass_rate < 0.75` plus `baseline_n_trials`, `baseline_model`, and `baseline_harness`.
  - `clean_control`: requires untouched-base green (`baseline_pass_rate === 1.0`); any agent source edit diff sets `clean_control_churn = true` and `verified_solve = false`.
- `image_digest`: optional OCI digest (`^sha256:[0-9a-f]{64}$`) beside required `repo` and 40-char `base_sha`.

## CLI Commands (Zero Live API Calls)

```bash
# Run full synthetic gold 2x2, determinism check, zero-solve edge, multi-file oracle, and NC-1..NC-8 + NC-9
bun scripts/evals/harness-2x2-economics/cli.ts selftest

# Validate an unsaturated Gym case manifest (defect <0.75, clean_control === 1.0)
bun scripts/evals/harness-2x2-economics/cli.ts validate-manifest --manifest <manifest.json>

# Grade trial artifacts deterministically and compute ITT cost per verified solve
bun scripts/evals/harness-2x2-economics/cli.ts grade --manifest <manifest.json> --plan <plan.json> --trials <trials.jsonl>

# Print verified adapter capability matrix
bun scripts/evals/harness-2x2-economics/cli.ts adapters

# Confirm live dispatch hard-refuses while PAID_RUNS_HELD=true
bun scripts/evals/harness-2x2-economics/cli.ts dispatch --live --model anthropic/claude-opus-5-5
```
