# Cross-Family Stop-Gate Confirmation on Claude Opus 5.5 (opus-stop-gate-52-2026-12)

Written 2026-12-13 before any counted trial; frozen on merge to `main`. Plan: [prereg-harbor.json](prereg-harbor.json). Task split: [subsets.json](subsets.json) (`sha256:805937cc0edb153833647f294b3c3dcb1691c1d318ca5cdae8f2e5294539e918`). Statistics: [analysis-spec.json](analysis-spec.json).

**Question:** Across all 52 difficulty-filtered Terminal-Bench 2.1 scoreboard tasks (2 attempts each, 208 trials, one primary contrast), does standalone cross-family `--stop-gate` (`google:gemini-4-neon` observer, fail-open, high effort, max 2 reminders) raise solve rate or lower cost per solved task on **Claude Opus 5.5** over plain Pi `1.5.0`?

## Eval loop

- Size: counted run
- Paid budget: $450 (proxy-metered under a $450 all-in stop: $25 calibration reserve plus one $425 counted shard lease in [prereg-harbor.json](prereg-harbor.json))
- Model judge: none (deterministic container pytest verifiers)

## What the result changes

- **Adopt `--stop-gate` for Claude Opus 5.5 and recommend porting to QM/Pi:** If `opus-stop-gate` clears two-sided `p < 0.05` over `opus-plain` across all 52 tasks (at least 10 discriminating tasks, single contrast, seed 7, 10,000 draws) on **either** higher solve rate (positive gain, task-clustered sign-flip and bootstrap `p < 0.05`) **or** cost per solved task (paired bootstrap `p < 0.05`, 95% ratio below `1.0x`, and solve-rate non-inferiority within `-3 pp` at one-sided `p < 0.05`), we adopt `--stop-gate` as default Pi `1.5.0` check for Opus 5.5 and recommend porting it to QM and Pi.
- **Keep plain Pi `1.5.0`:** If neither bar clears (or fewer than 10 tasks separate the setups), we report the null or loss plainly, keep plain Pi `1.5.0` as default for Opus 5.5, do not recommend porting `--stop-gate`, and publish failure traces.

## Stage 0

- Unforced activation: 50.0% (2/4 logged `stop_gate_checked` trials; 3/4 including a pre-timeout observer call; 5/5 on the disjoint pilot)
- Baseline pass rate: 50.0% (2/4 on `opus-plain`, below the 75% ceiling)
- Plain-arm false-positive marker rate: 0.0% (0/4 calibration, 0/9 combined)
- Stage-0 spend: $8.29 ($8.2940022 ledger; $10.79 all-in across preflights, calibration, and pilot; $0.000000 trial diff)
- Stage-0 receipt: stage0-receipt.json
- Stage-0 receipt sha256: 3566dd0123fda2bb8e6943356b9dee9279746712c18df13bd0d8e0dadf5d8e18

## Pilot

| Arm | Arm budget | Pilot cap |
|---|---:|---:|
| opus-plain | $210 | $12.00 |
| opus-stop-gate | $215 | $13.00 |

- Part under test ran: yes (10/10 disjoint `kept_selection` pilot plus 8/8 calibration trials ran locally in Docker; 220/220 Anthropic calls at `output_config.effort=high`; 10/10 Google observer calls HTTP 200 with `thinkingLevel=high` and `submit_stop_gate_decision`; 0 observer errors, 0 clean-baseline leaks, $0.000000 diff)
- Tasks can be supplied: yes (all 52 Terminal-Bench 2.1 tasks pinned at `d49e28f1e4dd`, tree `76b4a01e975d`; 5 disjoint pilot tasks in `kept_selection` `47c98e487839`; all 34 fresh tasks untouched)

## Interim look

- Look at: 104 of 208 units (Half 1 `stage: "half"`, Attempt 1 across all 52 tasks)
- Stop bounds: operational, cache-hit, safety, and budget gate only (no efficacy peek). Enforce a `>= 310 s` timestamp-verified cooldown before Attempt 2 for Anthropic cache isolation. Halt or fix if either setup shows `>= 15%` cap/infra stops, `> 10%` observer errors, `> 15 pp` Opus cache-hit drop below plain, **`> 20%` terminal main-model safety blocks** (**any-provider safety markers**, including recovered mid-run and fail-open observer markers, tracked separately at `> 30%`), any clean-baseline leak, or re-projected spend `> $450`.

## Cost projection

- Spend stop: $450
- Pilot-priced projection: $127.13 ($241.22 95% upper bound across 208 counted trials and 18 calibration trials)
- Projection receipt: plan-cost-receipt.json

## Design and analysis

Both setups run `anthropic:claude-opus-5-5` at `high` effort on Pi `1.5.0` and Harbor `0.24.0` (`prices-2026-12-11.json`), `concurrency: 1`, `override_cpus: 2`, `override_memory_mb: 8192`, interleaved on `s01-opus` (`interleave_chunk: 13`). Observer calls share Harbor's task timeout; [analysis-spec.json](analysis-spec.json) adds checks on 34 fresh tasks outside [ideal-harness-v2-2026-12](../2026-12-ideal-harness-v2/report.md) (29 untouched), unblocked pairs, timeout-as-fail, in-flight observer timeouts, and 1:1 parity.
