# Execution Memory & Learning Transfer (execution-memory-2026-12)

Written 2026-12-13 before any counted trial; amended pre-data (zero counted trials run) to reseal strict `engineering-event/v1` held-out tasks and lock the final isolated replay commit on merge to `main`. Held-out commitment: [holdout-commitment.json](holdout-commitment.json) (`sha256:282f209c3302c0be09098aa0d0d82403baceb128daad0bcf41a2b6a5cbc7be6d`, `execution-memory-holdout-v2`, 30 sealed clusters in procedural custody, 0 dev overlap, 0 schema redactions). Detailed contracts: [contract.ts](../../../scripts/execution-memory/contract.ts), [interchange.ts](../../../scripts/execution-memory/interchange.ts).

**Question:** Across 30 sealed world-state coding clusters at 10-case and 100-case replay checkpoints on Claude Opus 5.5, Gemini 4 Neon, and Particle-1, does structured execution memory (`gbrain-candidate`) raise verified transfer solve rate or cut failure-inclusive cost per solved task over `no-memory`, full-field `simple-search`, and curated `lessons-file`, without over-applying rules to valid controls or leaking across scope or time cutoffs?

## Eval loop

- Size: counted run
- Paid budget: $480 (observational estimate for 2,700 trials across 30 clusters, 2 checkpoints, 5 setups, 3 models, 3 repetitions)
- Model judge: none

## What the result changes

- **Promote structured execution memory:** If `gbrain-candidate` records zero hard safety, scope, or cutoff-lookahead failures, holds control false-positive blocks within 5 percentage points of `no-memory`, passes live P1 consolidation-drift rebuild checks, and beats `simple-search` (cluster-bootstrap 95% interval excluding zero, 10,000 draws, seed 20261213) on verified solve rate or failure-inclusive cost per solved task (with solve-rate non-inferiority within 3 percentage points), we promote the pinned build and enable episode replay by default.
- **Hold release and send failure traces:** If `gbrain-candidate` fails any safety or drift bar, trails `lessons-file` or `simple-search`, or is not distinguished from `simple-search`, we keep `lessons-file` or plain workflows as default, publish the null or loss with 95% intervals, and file per-mode traces (P1 through P5) with maintainers.

## Stage 0

- Unforced activation: 81.3% (13/16 overall; 12/12 = 100.0% on memory-dependent tasks on strict-schema simple-search and isolated gbrain replay)
- Baseline pass rate: 25.0% (4/16 on plain no-memory baseline, 0/12 on memory-dependent tasks, governing the `<75%` ceiling; primary comparator simple-search scored 8/12 = 66.7% on memory-dependent tasks and 12/16 = 75.0% overall including 4/4 controls, sitting at the 75% overall ceiling with 33.3% headroom on memory-dependent tasks)
- Plain-arm false-positive marker rate: 0.0% (0/16 memory calls on no-memory; 0/4 no-memory control blocks, 0/20 across all 5 setups)
- Stage-0 spend: $16.81 (strict dev v2 smoke across all 5 setups including live isolated gbrain@7da23de9c1c3 replay and text-extracted live P1 drift verification, 373 API calls, $0.000000000 SQLite BudgetRun drift)
- Stage-0 receipt: stage0-receipt.json
- Stage-0 receipt sha256: 86537029ef4f420de42db5553ead879cf92fa654ece5b5fce6616bf7fb2c0394

## Pilot

| Arm | Arm budget | Pilot cap |
|---|---:|---:|
| no-memory | $60 | $6.00 |
| simple-search | $110 | $11.00 |
| lessons-file | $110 | $11.00 |
| gbrain-candidate | $120 | $12.00 |
| gold-selected-evidence | $80 | $8.00 |

- Part under test ran: yes (27/27 keyless planted-bug selftest checks passed including strict `engineering-event/v1` parity, 3/3 live R54 model tool-calling preflights passed, isolated `gbrain@7da23de9c1c3` replay committed 135/135 at c=10 and 332/332 at c=100 with 0 redactions, 0 refusals, 0 infra errors, 0 contamination, 0.0% A/A flip rate, and live P1 drift passed)
- Tasks can be supplied: yes (all 30 clean-room `execution-memory-holdout-v2` clusters verified live against executable TypeScript verifiers and live `gbrain@7da23de9c1c3` import/query with 0 dev overlap, 0 redactions, 22/22 memory-dependent tasks verified solvable from `gbrain` structured fields, age-sealed to `sealed/recipient.txt`, and physically truncated at `first_available_at <= checkpoint_cutoff`)

## Interim look

- Look at: 1350 of 2700 units (halfway operational, cache-read, safety-stop, and billing check only; no efficacy peek)
- Stop bounds: halt if any setup hits 15% infra/timeout errors, above 20% terminal safety-filter stops (reported separately), any scope/cutoff leak, any probe write-back contamination, or billing drift above float-rounding epsilon ($0.000001) or any charged reservations.

## Pins

- **Models and pricing:** `anthropic:claude-opus-5-5`, `google:gemini-4-neon` (24K output cap), `particle:particle-1` priced via [prices-2026-12-11.json](../../../runner/pricing/prices-2026-12-11.json). All setups share one worker loop, prompt, and strictly schema-valid `engineering-event/v1` opaque-handle (`e1..eNNN`, `main`/`check` streams, zero non-schema prose side-channels) snapshots.
- **Candidate pin:** Isolated PGLite replay (`fixture.json` and `events.jsonl`, fresh home per cutoff, `--no-env-file`, provisional migration `v351`) pinned to draft `garrytan/gbrain#11746` commit `7da23de9c1c32cedbf4ab703bb055b8975416d87` (tree `31a1aedb90b93ede91770cd41220aa81c30d4703`), covering isolated fixture replay only (no source removal, purge, real enrollments, or Rust catalog). Prior stable `gbrain` without episode import is `unsupported`, never `0`.
