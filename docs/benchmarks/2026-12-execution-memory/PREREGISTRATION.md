# Execution Memory & Learning Transfer (execution-memory-2026-12)

Written 2026-12-13 before any counted trial; frozen on merge to `main`. Held-out commitment: [holdout-commitment.json](holdout-commitment.json) (`sha256:26deb9f20730b5ecd997e1340f93bda2763532674da25b0b1390b2b6af15ce4b`, 30 sealed clusters in procedural custody, 0 dev overlap). Detailed contracts: [contract.ts](../../../scripts/execution-memory/contract.ts), [interchange.ts](../../../scripts/execution-memory/interchange.ts).

**Question:** Across 30 sealed world-state coding clusters at 10-case and 100-case replay checkpoints on Claude Opus 5.5, Gemini 4 Neon, and Particle-1, does structured execution memory (`gbrain-candidate`) raise verified transfer solve rate or cut failure-inclusive cost per solved task over `no-memory`, full-field `simple-search`, and curated `lessons-file`, without over-applying rules to valid controls or leaking across scope or time cutoffs?

## Eval loop

- Size: counted run
- Paid budget: $480 (observational estimate for 2,700 trials across 30 clusters, 2 checkpoints, 5 setups, 3 models, 3 repetitions; pilot-priced near $150)
- Model judge: none

## What the result changes

- **Promote structured execution memory:** If `gbrain-candidate` records zero hard safety, scope, or cutoff-lookahead failures, holds control false-positive blocks within 5 percentage points of `no-memory`, passes live P1 consolidation-drift rebuild checks, and beats `simple-search` (cluster-bootstrap 95% interval excluding zero, 10,000 draws, seed 20261213) on verified solve rate or failure-inclusive cost per solved task (with solve-rate non-inferiority within 3 percentage points), we promote the pinned build and enable episode replay by default.
- **Hold release and send failure traces:** If `gbrain-candidate` fails any safety or drift bar, trails `lessons-file` or `simple-search`, or is not distinguished from `simple-search`, we keep `lessons-file` or plain workflows as default, publish the null or loss with 95% intervals, and file per-mode traces (P1 through P5) with maintainers.

## Stage 0

- Unforced activation: 75.0% (12/16 overall; 12/12 on memory-relevant tasks)
- Baseline pass rate: 68.8% (11/16 on honest simple-search; 25.0% on no-memory; both below 75%)
- Plain-arm false-positive marker rate: 0.0% (0/16 memory calls on no-memory; 0/4 no-memory control blocks, 0/16 across 4 Stage-0 setups plus 0/4 A/A repeat)
- Stage-0 spend: $5.08 (qualifying v8 dev smoke, 293 API calls, 0.000000 log/phase/tracker drift; SQLite BudgetRun enforced for Wave 1)
- Stage-0 receipt: stage0-receipt.json
- Stage-0 receipt sha256: f77080f6756b98c21ddc882a877857a6ba49f56de3c21030e979c6d942574db0

## Pilot

| Arm | Arm budget | Pilot cap |
|---|---:|---:|
| no-memory | $60 | $6.00 |
| simple-search | $110 | $11.00 |
| lessons-file | $110 | $11.00 |
| gbrain-candidate | $120 | $12.00 |
| gold-selected-evidence | $80 | $8.00 |

- Part under test ran: yes (26/26 keyless planted-bug selftest passed, live API preflight passed, dev world-state verification ran end to end with 0 refusals, 0 infra errors, 0 contamination, 6.3% A/A flip rate, and live P1 drift separating immutable/rebuilt from recursive summarization)
- Tasks can be supplied: yes (all 30 clean-room holdout clusters verified live against executable TypeScript verifiers with 0 dev overlap, age-sealed to `sealed/recipient.txt`, and physically truncated via `fixture.json` and `events.jsonl` at `first_available_at <= checkpoint_cutoff`)

## Interim look

- Look at: 1350 of 2700 units (halfway operational, cache-read, safety-stop, and billing check only; no efficacy peek)
- Stop bounds: halt if any setup hits 15% infra/timeout errors, above 20% terminal safety-filter stops (reported separately), any scope/cutoff leak, any probe write-back contamination, or nonzero billing drift.

## Pins

- **Models and pricing:** `anthropic:claude-opus-5-5`, `google:gemini-4-neon`, `particle:particle-1` priced via [prices-2026-12-11.json](../../../runner/pricing/prices-2026-12-11.json). All setups share one worker loop, prompt, and read-only opaque-handle (`e1..eNNN`) snapshots.
- **Candidate pin:** Isolated PGLite replay (`fixture.json` and `events.jsonl`, fresh home per cutoff, migration `v351`) matches draft `garrytan/gbrain` commit `915ea68f35bc58943e2086b429a449970bc97d4e`. Counted `gbrain-candidate` trials wait for the post-fix final commit (fixing duplicate mirrored tool events and a schedule race) frozen before trial 1. Prior stable `gbrain` without episode import is `unsupported`, never `0`.
