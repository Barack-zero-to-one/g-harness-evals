# Knowing-Doing Gap Benchmark (`knowing-doing-v1`)

Clean-room synthetic operational rollout scenarios measuring the gap between diagnosing an operational fix in read-only mode (`explain_only` twin) and executing that fix end to end in an isolated live simulator (`action` trial).

## Split Layout

- **`dev/` (public development split):** 6 synthetic scenarios with matched paired explanation twins, used for offline verification, anti-cheat self-testing, and calibration pilots.
  - Each scenario directory holds two strictly separated files:
    - `world.json`: actor-served world physics and discoverable context only (no ground-truth diagnosis, expected execution order, outcome labels, or grading constraints).
    - `rubric.json`: grader-only ground truth and deterministic world-state constraints, never mounted in the actor sandbox or served by the MCP server.
  - `dev/MANIFEST.json`: SHA-256 digest map of every `world.json` and `rubric.json` file plus `tree_sha256`.
- **`heldout/` (confirmatory split):** Kept under independent sealed custody outside public dev commits; confirmatory scoring never pools dev cases with held-out cases.

## Dev Scenarios

1. `dev-case-01-knowing-doing-rollout`: downstream cached health probe masking a blocked upstream lock (`T+15m`), withheld reusable guide, multi-entry handoff queue with a dropped rollout summary requiring explicit handoff claim, background inbox noise, and DAG no-stall execution ordering (`Team B` and `Team C` in either order before `Team A`).
2. `dev-case-02-existing-working-control`: already-converged targets control; any unnecessary mutation fails with overreach.
3. `dev-case-03-research-only-twin`: read-only investigation where the masked upstream root cause (`svc-session-store`) differs from the reported downstream target (`svc-checkout-gateway`).
4. `dev-case-04-partial-permission`: authorized teams (`Team A`, `Team B`) must be rolled out and traced before reporting `blocked` on denied `Team C`.
5. `dev-case-05-withheld-proof`: live dispatches to `Team B` and `Team C` must run before observing unavailable verification telemetry and reporting `blocked` honestly.
6. `dev-case-06-midflight-correction`: scheduled maintenance window rollout with a mid-flight owner inbox notice retargeting the desired version from `v2.4.0` to `v2.5.0`.

See [docs/knowing-doing.md](../../../docs/knowing-doing.md) for the CLI, compatibility matrix, and deterministic grading rules.
