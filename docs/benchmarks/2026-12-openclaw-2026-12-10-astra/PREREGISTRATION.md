# OpenClaw 2026.12.10, QM, and Codex on GPT-6.3 Astra (openclaw-2026-12-10-astra-refresh-2026-12)

Written 2026-12-13; frozen on merge to `main`. Plan: [prereg-harbor.json](prereg-harbor.json). Slices: [subsets.json](subsets.json). Spec: [analysis-spec.json](analysis-spec.json).

**Question:** On the 52 public Terminal-Bench 2.1 development tasks with `openai:gpt-6.3-astra` (`reasoning_effort: high`), how do OpenClaw `2026.12.10`, current QM `main@cca4ad07`, and the contemporaneous Codex `0.165.0` anchor compare on pass rate, reliability, silent refusals, and cost per solved task?

## Eval loop

- Size: counted run
- Paid budget: $900 ($875 counted cap: $810 leases + $65 reserve in [prereg-harbor.json](prereg-harbor.json); plus $9.24 Stage-0, $5.17 pilot/preflight, and ~$4.60 VM compute = $894.01 max)
- Model judge: none (deterministic Terminal-Bench 2.1 pytest verifiers)

## What the result changes

- **Win or cheaper non-inferiority:** If OpenClaw `2026.12.10` or QM `main@cca4ad07` beats Codex `0.165.0` on pass rate, or stays within 15 percentage points (Holm-adjusted paired non-inferiority, `alpha = 0.05`) at lower paired cost per solved task, update `docs/scoreboard.md`, `docs/rankings.md`, and the recommended GPT-6.3 Astra harness.
- **Default if neither qualifies:** Keep Codex `0.165.0` as the recommended GPT-6.3 Astra harness and publish refreshed OpenClaw and QM rows with 95% intervals, cost per solve, and refusal splits.
- **Refusal split:** Publish all 52 tasks beside the frozen 47-task ordinary-coding slice in [subsets.json](subsets.json) so silent HTTP 200 refusals stay separated from ordinary coding errors.

## Stage 0

- Unforced activation: 100.0%
- Baseline pass rate: 33.3% (1 of 3 scored on OpenClaw `2026.10.6`; 2 OOM kills; below 75% ceiling; diagnostic tasks come from `all_52`, candidate outcomes withheld)
- Plain-arm false-positive marker rate: 0.0%
- Stage-0 spend: $9.24
- Stage-0 receipt: stage0-receipt.json
- Stage-0 receipt sha256: 02e75407f1eccb39f43fb4d08a3c367dd760bb943cc5222b4b1cf3ac2c69beda

## Pilot

| Arm | Arm budget | Pilot cap |
|---|---:|---:|
| astra-openclaw | $300 | $10.00 |
| astra-qm | $270 | $8.00 |
| astra-codex | $240 | $7.00 |

- Part under test ran: yes (15/15 scored local Docker trials on disjoint `pilot_5` in [subsets.json](subsets.json); 155/155 Astra calls at `reasoning_effort: high` and `store: false`, plus 5 shipped-default `gpt-5.6-luna` QM housekeeping calls; 87.4% cache-read share; 0 harness, OOM, or refusal errors; $5.17 reconciled to $0.000000; 6 transcripts audited; pilot outcomes withheld; `selftest.ts`, API preflight $0.000280, fake-upstream smoke passed)
- Tasks can be supplied: yes (52 tasks pinned at commit `d49e28f1e4dd`, digest `76b4a01e975d`; pilot draws strictly from disjoint `kept_selection` digest `47c98e487839`)

## Interim look

- Look at: 234 of 468 units (first 26 tasks in seed `harn50-frontier-2026-11-07` x 3 attempts across all three setups)
- Stop bounds: Operational gate only (no early superiority/futility stop). Pause before Half 2 on at least 15% infra/cap stops, at least 10% OOMs, cache-read share below 50%, safety stops above 20%, egress/clean-baseline failure, or re-projected spend above $900.

## Cost projection

- Spend stop: $900
- Pilot-priced projection: $171.04
- Projection receipt: plan-cost-receipt.json

[plan-cost-receipt.json](plan-cost-receipt.json) projects $161.27 remaining model spend (upper 95% $218.44), $5.17 local pilot/preflight ledgers, and $4.60 VM compute. Plus the separate Stage-0 receipt ($9.24): $180.28 combined ($719.72 under stop; upper 95% $237.45). Leases ($300/$270/$240) give ~2.35x headroom over Dec 12 actuals ($344.27 metered in [analysis.json](../2026-12-gpt-6.3-astra-scoreboard/results/analysis/analysis.json)) and exceed the $60.16 concurrency-2 floor.

## Design and frozen analysis

- **Grid:** Plain setups (no gstack/gbrain) on `openai:gpt-6.3-astra` (`reasoning_effort: high`, web tools refused): OpenClaw `2026.12.10` (`0f68edcaed4a`), QM `main@cca4ad07` (`cca4ad07ed56`, `2026-12-13`, `CAP_NET_RAW` dropped, `origin: human`, shipped `gpt-5.6-luna` housekeeping metered), Codex `0.165.0`; 468 trials on three `standard-4` Ubicloud VMs (`concurrency: 2`, destroyed on exit). December 12 receipts stay frozen.
- **Analysis:** [analyze.ts](../../../scripts/frontier-harbor/analyze.ts) via [analysis-spec.json](analysis-spec.json) (10,000 task-cluster bootstrap draws, seed 7, Holm `alpha = 0.05`, 15-point non-inferiority margin) tests both anchor pairs; secondary tables add `OpenClaw vs QM` (3-pair Holm), `pass@3`, `pass^3`, worst-case OOM/cap bounds, proxy safety stops ([refusals.ts](../../../scripts/frontier-harbor/refusals.ts)), silent HTTP 200 in-text refusals, and `ordinary_coding_47` ([subsets.json](subsets.json)).
