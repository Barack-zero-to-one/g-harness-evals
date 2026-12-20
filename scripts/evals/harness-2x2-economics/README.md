# Harness 2x2 Economics Offline Grader & Frozen Budget Protocol (v1.2)

Deterministic, zero-LLM offline grading, headroom preflight, defect-vs-restraint separation, Harbor-external hidden-check isolation, restart-safe budget enforcement, and cluster-aware Intent-to-Treat (ITT) cost-per-verified-solve aggregation for a matched 2 frontier models x 2 interfaces factorial on unsaturated coding-gym cases.

## Hard Lock Status

- `PAID_RUNS_HELD = true` in [types.ts](types.ts).
- All live external provider calls and cloud VM dispatches are refused with `HE-ECON2X2-HELD-001` while the lock is active, and `installOfflineFetchGuard()` blocks `globalThis.fetch` at runtime inside both `cli.ts` and `runOfflineSelftest()`.

## Matched 2x2 Design (v1.2 Locked Defaults)

- **Frontier models:** `google/gemini-4-neon` and `anthropic/claude-opus-5-5` (pricing pinned in [prices-2026-12-11.json](../../../runner/pricing/prices-2026-12-11.json); zero smaller substitutes).
- **Effort mode (primary locked):** Wire-matched `high` (`wire_effort = "high"` on both `google/gemini-4-neon` and `anthropic/claude-opus-5-5`, holding effective reasoning effort strictly constant across all 4 cells under `require_cross_model_wire_effort_parity = true`). Both `requested_effort` and `wire_effort` are recorded separately per trial. Platform-tier `xhigh` Opus (`wire_effort = "xhigh"`) paired with Neon max native `high` (`require_cross_model_wire_effort_parity = false`, still enforcing identical effort within each model's interface pair) is supported as an explicitly labeled secondary slice.
- **Primary interface pair (locked):** `pi-direct` ([harnesses/pi/pin.json](../../../harnesses/pi/pin.json), minimal 4-tool loop, zero housekeeping calls) vs `pi-review-loop` ([scripts/ideal-harness/extension.ts](../../ideal-harness/extension.ts), structured `lean_review` + folding + verification hooks on identical native Pi 1.5.0 wire transports). Pre-live note: [harnesses/pi/adapter.sh](../../../harnesses/pi/adapter.sh) currently hardcodes `--thinking medium` and requires effort + extension wiring before any live execution.
- **Secondary cross-harness option:** `pi-direct` vs `openclaw-workspace` ([harnesses/openclaw/pin.json](../../../harnesses/openclaw/pin.json), native Anthropic and Google providers, with shipped Anthropic housekeeping metered in full).
- **Excluded / caveated adapters:** `qm` currently supports `anthropic`, `openai`, `openrouter`, and `particle` only (`HE-QM-001` refuses native `google:*`; see [qm_harbor.py](../../frontier-harbor/qm_harbor.py)); `hermes` strips Anthropic thinking signatures behind a local metering proxy ([frontier_settings.py](../../frontier-harbor/frontier_settings.py)); single-vendor harnesses (`claude-code`, `codex`, `cursor`, `gemini-cli`) cannot run both frontier models natively.
- **Uniform billing-route class:** Controlled 2x2 matrices require a single billing-route class across all 4 cells (`direct-native` OR `openrouter-zdr`), never mixing native provider pricing routes and third-party proxy/router billing routes across compared models or interfaces.

## Gym Case Contract v1.2 Highlights

- **Defect solving vs clean-control restraint strictly separated:** `verified_solves`, `pass_rate`, and `itt_cost_per_verified_solve_*` are computed strictly over `case_kind === "defect"` trials (`defect_total_usd / defect_verified_solves`, `null` + `*_is_infinite: true` at `0` defect solves). `clean_control` trials never enter the defect ITT denominator and are graded separately as `justified_non_action` (`verified_restraint = true`, requiring zero edits + green oracle + positive verification evidence), `unverified_passivity` (zero edits + zero verification), or `needless_churn`.
- **Verified oracle execution & Harbor isolation:** Exact element-wise `oracle_cmd_executed === gymCase.oracle_cmd` is enforced on every trial (`HE-ECON2X2-ORACLE-001`). Supports both `oracle_location: "workspace_protected"` and `"external_harbor"` (hashing `protected_oracle_paths` strictly outside `workspaceDir` and failing closed with `HE-ECON2X2-HARBOR-001` on boundary breach).
- **Cluster-aware ITT CPS uncertainty:** Single-cell and paired ITT CPS bootstrap intervals aggregate by `cluster_id` before resampling and emit `null` + `"insufficient_clusters"` when unique clusters `< 2`.
- **Offline blind-pack binding vs live preflight:** Accepts `^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$` case IDs, optional `prompt_sha256`/`prompt_ref`/`provenance`/`source_pack_id`/`source_pack_sha256`/`harbor_env`, `baseline_status: "unmeasured_offline_pending_calibration"` for offline binding (hard-rejected by `--live-preflight` and 2x2 factorial runs), and untouched-base `clean_control` (`baseline_source: "untouched_base_oracle"`, `baseline_pass_rate === 1.0`) without requiring `baseline_model`/`baseline_harness`.

## CLI Commands (Zero Live API Calls)

```bash
# Run full synthetic gold 2x2, determinism check, zero-defect-solve edge, multi-file oracle, and NC-1..NC-11
bun scripts/evals/harness-2x2-economics/cli.ts selftest

# Validate a Gym case manifest (add --live-preflight to hard-require measured defect baselines <0.75)
bun scripts/evals/harness-2x2-economics/cli.ts validate-manifest --manifest <manifest.json> [--live-preflight]

# Grade trial artifacts deterministically and compute defect-only ITT cost per verified solve
bun scripts/evals/harness-2x2-economics/cli.ts grade --manifest <manifest.json> --plan <plan.json> --trials <trials.jsonl>

# Print verified adapter capability matrix
bun scripts/evals/harness-2x2-economics/cli.ts adapters

# Confirm live dispatch hard-refuses while PAID_RUNS_HELD=true
bun scripts/evals/harness-2x2-economics/cli.ts dispatch --live --model anthropic/claude-opus-5-5
```
