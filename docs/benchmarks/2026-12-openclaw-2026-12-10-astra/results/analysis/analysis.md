# Frontier harness analysis: openclaw-2026-12-10-astra-refresh-2026-12

Method: task mean (each task's mean pass over its scored attempts, then the mean over tasks); task-clustered percentile bootstrap intervals; pairs from runner/stats/paired.ts clusteredPairedDelta over per-task means of the attempts scored in both cells, Holm within model across primary pairs for the two-sided sign-flip p and for the one-sided non-inferiority p. Seed 7, 10000 draws, alpha 0.05, non-inferiority margin 15 points. harness_error counts as a fail; model_error, infra_error and exam_fault are excluded, counted per cell and dropped pairwise. 0 trial(s) confirmed as answer-key lookups count as fails. No ranks: rows and columns follow the spec.

## Verdict tags

Each cell gets the first tag whose rule holds, in this order:

- **home**: the model's home harness; every other cell of the model is compared with it.
- **incomplete**: the cell or its home cell has a planned trial with no record, or the pair has fewer than min_paired_tasks (10 by default) tasks with an attempt scored in both cells: reported from what exists, no claim.
- **descriptive**: an extension cell (descriptive in the spec, for example one attempt per task): estimate and intervals only, no test and no non-inferiority claim.
- **behind**: a primary pair whose two-sided task-level sign-flip p, Holm-adjusted across the model's primary pairs, is at or below alpha with the cell below its home.
- **no-room**: can't tell: no room to improve: a primary pair that is not behind and would be within-15, but fewer than min_paired_tasks of its paired tasks are ones the run can tell apart (a task every main cell passed on every attempt, or every main cell failed on every attempt, can't), or on those tasks the home cell's passes leave the cell less than 15 points to fall.
- **within-15**: a primary pair that is not behind and whose one-sided non-inferiority p at a 15-point margin (the share of task-bootstrap draws of cell minus home at or below -15 points), Holm-adjusted across the model's primary pairs, is at or below alpha.
- **saturated**: a primary pair that is neither behind nor within-15 and whose home cell averages at least saturated_at (95% by default) on the paired tasks, or where no paired task differs: a ceiling, not a tie.
- **inconclusive**: every other primary pair: the data show neither that the cell is within 15 points of its home nor that it is behind.

## Harness x model

Each cell: pass rate [95% CI]; cost per solve [95% CI]; median wall time (contended); verdict.

| Harness | GPT-6.3 Astra |
|---|---|
| codex | 79.5% [68.6%, 89.7%]<br>$0.8407 per solve [$0.6185, $1.1502] (metered; $5.4789 charged at reservation left out)<br>201.7 s median (contended)<br>**home** |
| openclaw | 76.3% [65.4%, 86.5%]<br>$0.8760 per solve [$0.7113, $1.0964] (metered; $0.0000 charged at reservation left out)<br>225.2 s median (contended)<br>**no-room** |
| qm | 80.1% [69.9%, 89.7%]<br>$0.9539 per solve [$0.6875, $1.3127] (metered; $5.8353 charged at reservation left out)<br>165.7 s median (contended)<br>**no-room** |

## Pairs: cell minus home

Differences are in percentage points. The 90% lower bound is the bootstrap bound the non-inferiority test compares with the margin. Holm runs within each model across its primary pairs; extension pairs carry no test.

| Model | Cell | Home | Cell / home task mean | Difference [95% CI] | 90% lower bound | Tasks paired (dropped) | p (sign-flip) | Holm p | Non-inferiority p | Holm non-inferiority p | Harness flip [95% CI] | Cost-per-solve ratio [95% CI] | Verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| GPT-6.3 Astra | astra-openclaw | astra-codex | 76.3% / 79.5% | -3.2 [-7.7, +0.6] | -7.1 | 52 (0) | 0.2750 | 0.5499 | 0.0001 | 0.0002 | 7.1% [2.6%, 12.2%] | 1.04x [0.92x, 1.21x] | no-room |
| GPT-6.3 Astra | astra-qm | astra-codex | 80.1% / 79.5% | +0.6 [-3.8, +6.4] | -3.2 | 52 (0) | 1.0000 | 1.0000 | 0.0001 | 0.0002 | 6.6% [1.9%, 12.2%] | 1.13x [0.99x, 1.31x] | no-room |

### Power
- astra-openclaw vs astra-codex: at alpha 0.05: with 52 pairs in 52 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.0642; the observed delta is below that size, so a null result here is not evidence of no effect; at the first Holm step (alpha 0.025): minimum detectable difference about +7.1 points.
- astra-qm vs astra-codex: at alpha 0.05: with 52 pairs in 52 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.0747; the observed delta is below that size, so a null result here is not evidence of no effect; at the first Holm step (alpha 0.025): minimum detectable difference about +8.2 points.

## Noise: rerun flip and harness flip per model

Rerun flip: how often two attempts of the same harness disagree on a task. Harness flip: how often one attempt each of two harnesses disagree. Harness flip above rerun flip is disagreement the harness adds.

| Model | Rerun flip [95% CI] (tasks) | Harness flip [95% CI] (tasks) | Harness minus rerun |
|---|---|---|---|
| GPT-6.3 Astra | 6.0% [2.6%, 10.3%] (52) | 7.4% [3.3%, 12.1%] (52) | +1.4 |

## Drift: home cell attempt 2 minus attempt 1

Attempt 2 of each home cell runs interleaved with the main stage. Flagged when the difference is larger than the preregistered threshold (+10.0 points).

| Model | Home cell | Attempt 1 / attempt 2 | Difference [95% CI] | Tasks | Flag |
|---|---|---|---|---|---|
| GPT-6.3 Astra | astra-codex | 76.9% / 80.8% | +3.8 [+0.0, +9.6] | 52 | within threshold |

## Reliability and exclusions per cell

| Cell | k | pass^k [95% CI] | pass@k [95% CI] | Rerun flip [95% CI] | Tasks / scored trials | Excluded (model / infra / exam) | Harness errors as fails | Lookups as fails | Cap stops | Unstarted | USD total |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Codex | 3 | 76.9% [65.4%, 88.5%] | 82.7% [73.1%, 92.3%] | 3.8% [0.0%, 9.0%] | 52 / 156 | 0 / 0 / 0 | 4 | 0 | 0 | 0 | $104.2446 metered + $5.4789 reserved |
| OpenClaw | 3 | 71.2% [57.7%, 82.7%] | 84.6% [75.0%, 94.2%] | 9.0% [3.8%, 15.4%] | 52 / 156 | 0 / 0 / 0 | 2 | 0 | 0 | 0 | $104.2455 metered + $0.0000 reserved |
| QM | 3 | 74.0% [62.0%, 86.0%] | 82.0% [70.0%, 92.0%] | 5.2% [1.3%, 10.5%] | 52 / 153 | 0 / 3 / 0 | 4 | 0 | 0 | 0 | $116.3803 metered + $5.8353 reserved |
