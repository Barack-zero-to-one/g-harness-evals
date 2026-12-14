# Minimal Portable Core vs Multi-Layer Orchestration (simplify-278121-2026-12)

Written 2026-12-13 before any counted trial; frozen on merge to `main`. Runner: [runner.ts](../../../scripts/simplify-278121/runner.ts). Reconciler: [reconcile.py](../../../scripts/simplify-278121/reconcile.py). Scorer: [scorer.ts](../../../scripts/simplify-278121/scorer.ts). Pricing: [prices-2026-12-11.json](../../../runner/pricing/prices-2026-12-11.json).

**Question:** Across 30 clean-room workflow tasks (`SIM-01` through `SIM-30`) on **Claude Opus 5.5**, **Gemini 4 Neon** (24,576 output-token cap), and **Particle-1** (3 repetitions each, 810 counted trials), does a zero-LLM-token deterministic reconciler (`minimal_enhanced`) stay within 8 percentage points of multi-layer orchestration (`full_orchestration`) on verified solve rate while cutting all-in cost per solved task, human active minutes, and latency?

## Eval loop

- Size: counted run
- Paid budget: $180 (observational estimate $150-$160 all-in across 810 counted trials, the 102-output blind-judge calibration panel, and ephemeral `standard-4` Ubicloud VMs destroyed on exit)
- Model judge: openai:gpt-6.3-astra (for Anthropic outputs) and anthropic:claude-opus-5-5 (for Google and Particle outputs) on Stratum 6 (SIM-26 through SIM-30) only; Strata 1-5 use deterministic verifiers

## What the result changes

- **Recommend adopting the minimal portable core:** If `minimal_enhanced` passes all four safety invariants (`E1`-`E4`) with zero S0 defects, stays within -8 percentage points of `full_orchestration` on paired solve rate (Holm-adjusted across models, `alpha = 0.01`, 10,000 task-cluster bootstraps, seed 20261213), beats `bare` on multi-step completion, and cuts all-in cost per solved task or human active minutes ($10k/h floor, $25k/h planning) without worse `pass^3` reliability, recommend simplifying orchestration to the portable core (explicit owner review required; zero automatic rollout).
- **Keep current orchestration or revise:** If `minimal_enhanced` violates `E1`-`E4`, trails `full_orchestration` past -8 percentage points on solve rate or `pass^3`, or fails to cut cost or human minutes, keep current orchestration, publish the null or loss with 95% intervals (including Kaplan-Meier latency and unfinished-at-24h), and file per-stratum failure traces.

## Stage 0

- Unforced activation: 100.0%
- Baseline pass rate: 40.0% (2/5 bare across Strata 2-6 on the initial 28-turn local smoke; <=60.0% after SIM-06 clarification before counted 45-turn Docker calibration updates; candidate outcomes withheld per R112)
- Plain-arm false-positive marker rate: 0.0%
- Stage-0 spend: $12.25
- Stage-0 receipt: stage0-receipt.json
- Stage-0 receipt sha256: e4fa6e1095b05171a352293133f08233e2a2d1094946fc3d78ca0fd02400534d

## Pilot

| Arm | Arm budget | Pilot cap |
|---|---:|---:|
| bare | $50 | $5.00 |
| minimal_enhanced | $50 | $5.00 |
| full_orchestration | $80 | $8.00 |

- Part under test ran: yes (71/71 keyless M1-M8 selftest passed, stdlib-only reconciler verified unmounted, 4/4 live API preflight passed, 60-trial smoke passed with 0/60 infra errors, $0.000001 three-way drift, and 0/6 A/A flips; internal receipt sha256 `6789bbf28a9e8313cc2835f021b10f84f1068c654e821a59c8ba9db834d8211a`)
- Tasks can be supplied: yes (all 30 synthetic clean-room tasks under `tasks/simplify-278121/SIM-01..SIM-30`, zero `solution/solve.sh`, 30/30 starters fail, 30/30 references pass, all verifier signatures audited)
- Judge passes R78: yes (pre-counted Stratum-6 cross-family blind judge passed 10/10 swap consistency and 10/10 redaction checks; 102-output calibration panel below gates counted Stratum-6 scoring)

## Judge check

| Arm | Labelled outputs | Kappa bar |
|---|---:|---:|
| bare | 34 | 0.6 |
| minimal_enhanced | 34 | 0.6 |
| full_orchestration | 34 | 0.6 |

- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can't tell")
- Panel families: xai, meta, deepseek
- Can't tell cap: <= 15%

## Interim look

- Look at: 270 of 810 units (Attempt 1 across all 30 tasks, 3 setups, and 3 models = 90 trials/model; operational, cache-read, safety-stop, and billing check only with zero efficacy peeking)
- Stop bounds: halt before Attempts 2 and 3 if any setup hits >= 15% infra/timeout errors, > 20% terminal safety-filter stops (reported separately), Anthropic cache read < 70%, billing drift > $0.0001, or any grader identity leak. Enforce >= 310 s cooldown between consecutive Anthropic attempts.
