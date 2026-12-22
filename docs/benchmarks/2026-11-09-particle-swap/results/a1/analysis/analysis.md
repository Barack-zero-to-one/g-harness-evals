# Frontier harness analysis: particle-swap-a1-2026-11

Method: task mean (each task's mean pass over its scored attempts, then the mean over tasks); task-clustered percentile bootstrap intervals; pairs from runner/stats/paired.ts clusteredPairedDelta over per-task means of the attempts scored in both cells, Holm within model across primary pairs for the two-sided sign-flip p and for the one-sided non-inferiority p. Seed 7, 10000 draws, alpha 0.05, non-inferiority margin 15 points. harness_error counts as a fail, and so does an agent timeout whatever its grade (63 trial(s) here passed their tests and count as fails only because they hit the time limit); model_error, infra_error and exam_fault are excluded, counted per cell and dropped pairwise. 38 trial(s) confirmed as answer-key lookups count as fails. No ranks: rows and columns follow the spec.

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

| Harness | Opus 5.5 | GPT-6.1 Sol | particle-1 | DeepSeek-V4.1-Flash-1017 |
|---|---|---|---|---|
| hermes | 76.9% [66.0%, 86.5%]<br>$0.8182 per solve [$0.5015, $1.2936] (metered; $3.1739 charged at reservation left out)<br>395.7 s median (contended)<br>**home** | 83.3% [73.7%, 91.7%]<br>$0.3902 per solve [$0.2925, $0.5104] (metered; $4.2474 charged at reservation left out)<br>470.4 s median (contended)<br>**home** | 55.8% [44.9%, 67.3%]<br>$0.3749 per solve [$0.2290, $0.5885] (metered; $0.0000 charged at reservation left out)<br>936.6 s median (contended)<br>**home** | 61.9% [51.3%, 72.1%]<br>$0.1774 per solve [$0.1236, $0.2474] (metered; $1.3018 charged at reservation left out)<br>729.6 s median (contended)<br>**home** |
| openclaw | 76.3% [65.4%, 86.5%]<br>$0.8372 per solve [$0.5616, $1.2016] (metered; $0.0000 charged at reservation left out)<br>267.6 s median (contended)<br>**descriptive** | 77.6% [66.7%, 87.2%]<br>$0.4824 per solve [$0.3603, $0.6473] (metered; $13.0683 charged at reservation left out)<br>348.6 s median (contended)<br>**descriptive** | 57.7% [47.4%, 67.9%]<br>$0.3263 per solve [$0.2089, $0.4843] (metered; $0.0000 charged at reservation left out)<br>528.3 s median (contended)<br>**descriptive** | 62.5% [51.6%, 73.1%]<br>$0.1480 per solve [$0.1073, $0.2024] (metered; $4.2996 charged at reservation left out)<br>577.4 s median (contended)<br>**descriptive** |
| pi | 79.5% [69.9%, 88.5%]<br>$0.5534 per solve [$0.3400, $0.8294] (metered; $0.0000 charged at reservation left out)<br>188.6 s median (contended)<br>**descriptive** | 80.8% [71.2%, 89.7%]<br>$0.2194 per solve [$0.1654, $0.2912] (metered; $2.5991 charged at reservation left out)<br>237.2 s median (contended)<br>**descriptive** | 58.3% [48.1%, 68.6%]<br>$0.1287 per solve [$0.0850, $0.1875] (metered; $0.4609 charged at reservation left out)<br>341.7 s median (contended)<br>**descriptive** | 71.2% [60.9%, 80.8%]<br>$0.0812 per solve [$0.0614, $0.1069] (metered; $0.0000 charged at reservation left out)<br>393.4 s median (contended)<br>**descriptive** |
| dsh | 79.5% [69.2%, 89.1%]<br>$0.7071 per solve [$0.4415, $1.0468] (metered; $0.0000 charged at reservation left out)<br>251.5 s median (contended)<br>**descriptive** | 62.8% [53.2%, 72.4%]<br>$1.2721 per solve [$0.9313, $1.7344] (metered; $25.5565 charged at reservation left out)<br>384.2 s median (contended)<br>**descriptive** | 60.3% [49.4%, 70.5%]<br>$0.2444 per solve [$0.1663, $0.3487] (metered; $0.1580 charged at reservation left out)<br>503.5 s median (contended)<br>**descriptive** | 65.4% [54.5%, 75.6%]<br>$0.1071 per solve [$0.0824, $0.1396] (metered; $0.2252 charged at reservation left out)<br>523.8 s median (contended)<br>**descriptive** |

## Pairs: cell minus home

Differences are in percentage points. The 90% lower bound is the bootstrap bound the non-inferiority test compares with the margin. Holm runs within each model across its primary pairs; extension pairs carry no test.

| Model | Cell | Home | Cell / home task mean | Difference [95% CI] | 90% lower bound | Tasks paired (dropped) | p (sign-flip) | Holm p | Non-inferiority p | Holm non-inferiority p | Harness flip [95% CI] | Cost-per-solve ratio [95% CI] | Verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Opus 5.5 | opus-openclaw | opus-hermes | 76.3% / 76.9% | -0.6 [-10.3, +8.3] | -9.0 | 52 (0) | 1.0000 | no test | 0.0029 | no test | 18.2% [10.5%, 26.9%] | 1.02x [0.78x, 1.41x] | descriptive |
| Opus 5.5 | opus-pi | opus-hermes | 79.5% / 76.9% | +2.6 [-5.8, +10.3] | -3.8 | 52 (0) | 0.6487 | no test | 0.0001 | no test | 15.8% [9.0%, 23.3%] | 0.68x [0.48x, 0.97x] | descriptive |
| Opus 5.5 | opus-dsh | opus-hermes | 79.5% / 76.9% | +2.6 [-4.5, +10.3] | -3.2 | 52 (0) | 0.6170 | no test | 0.0001 | no test | 13.2% [7.1%, 20.1%] | 0.86x [0.62x, 1.29x] | descriptive |
| GPT-6.1 Sol | sol-openclaw | sol-hermes | 77.6% / 83.3% | -5.8 [-12.2, +0.0] | -10.9 | 52 (0) | 0.1123 | no test | 0.0032 | no test | 10.5% [5.1%, 16.7%] | 1.24x [1.01x, 1.51x] | descriptive |
| GPT-6.1 Sol | sol-pi | sol-hermes | 80.4% / 83.3% | -2.9 [-8.7, +2.6] | -7.7 | 52 (0) | 0.3941 | no test | 0.0001 | no test | 10.1% [5.4%, 15.5%] | 0.56x [0.49x, 0.65x] | descriptive |
| GPT-6.1 Sol | sol-dsh | sol-hermes | 63.5% / 83.3% | -19.9 [-27.9, -12.2] | -26.6 | 52 (0) | 0.0001 | no test | 0.8943 | no test | 25.9% [18.7%, 33.5%] | 3.26x [2.58x, 4.20x] | descriptive |
| particle-1 | particle-openclaw | particle-hermes | 57.7% / 55.8% | +1.9 [-9.0, +12.2] | -7.1 | 52 (0) | 0.8213 | no test | 0.0010 | no test | 33.5% [25.9%, 41.2%] | 0.87x [0.56x, 1.37x] | descriptive |
| particle-1 | particle-pi | particle-hermes | 58.3% / 55.8% | +2.6 [-7.1, +12.2] | -5.8 | 52 (0) | 0.7059 | no test | 0.0001 | no test | 30.3% [23.3%, 37.6%] | 0.34x [0.23x, 0.53x] | descriptive |
| particle-1 | particle-dsh | particle-hermes | 60.3% / 55.8% | +4.5 [-4.5, +13.5] | -3.2 | 52 (0) | 0.4190 | no test | 0.0001 | no test | 28.0% [20.7%, 35.7%] | 0.65x [0.48x, 0.95x] | descriptive |
| DeepSeek-V4.1-Flash-1017 | deepseek-openclaw | deepseek-hermes | 61.2% / 61.5% | -0.3 [-10.3, +9.6] | -8.7 | 52 (0) | 1.0000 | no test | 0.0023 | no test | 29.1% [21.7%, 36.8%] | 0.83x [0.68x, 1.03x] | descriptive |
| DeepSeek-V4.1-Flash-1017 | deepseek-pi | deepseek-hermes | 71.2% / 61.9% | +9.3 [+2.2, +17.0] | +3.2 | 52 (0) | 0.0207 | no test | 0.0001 | no test | 23.9% [17.3%, 31.1%] | 0.46x [0.36x, 0.59x] | descriptive |
| DeepSeek-V4.1-Flash-1017 | deepseek-dsh | deepseek-hermes | 65.4% / 61.9% | +3.5 [-3.8, +10.9] | -2.6 | 52 (0) | 0.3994 | no test | 0.0001 | no test | 23.2% [16.9%, 29.8%] | 0.60x [0.49x, 0.76x] | descriptive |

### Power
- opus-openclaw vs opus-hermes: at alpha 0.05: with 52 pairs in 52 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.1369; the observed delta is below that size, so a null result here is not evidence of no effect.
- opus-pi vs opus-hermes: at alpha 0.05: with 52 pairs in 52 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.1142; the observed delta is below that size, so a null result here is not evidence of no effect.
- opus-dsh vs opus-hermes: at alpha 0.05: with 52 pairs in 52 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.1053; the observed delta is below that size, so a null result here is not evidence of no effect.
- sol-openclaw vs sol-hermes: at alpha 0.05: with 52 pairs in 52 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.0878; the observed delta is below that size, so a null result here is not evidence of no effect.
- sol-pi vs sol-hermes: at alpha 0.05: with 52 pairs in 52 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.0788; the observed delta is below that size, so a null result here is not evidence of no effect.
- sol-dsh vs sol-hermes: at alpha 0.05: with 52 pairs in 52 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.1140; the observed delta is at least that size.
- particle-openclaw vs particle-hermes: at alpha 0.05: with 52 pairs in 52 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.1569; the observed delta is below that size, so a null result here is not evidence of no effect.
- particle-pi vs particle-hermes: at alpha 0.05: with 52 pairs in 52 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.1424; the observed delta is below that size, so a null result here is not evidence of no effect.
- particle-dsh vs particle-hermes: at alpha 0.05: with 52 pairs in 52 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.1333; the observed delta is below that size, so a null result here is not evidence of no effect.
- deepseek-openclaw vs deepseek-hermes: at alpha 0.05: with 52 pairs in 52 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.1465; the observed delta is below that size, so a null result here is not evidence of no effect.
- deepseek-pi vs deepseek-hermes: at alpha 0.05: with 52 pairs in 52 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.1045; the observed delta is below that size, so a null result here is not evidence of no effect.
- deepseek-dsh vs deepseek-hermes: at alpha 0.05: with 52 pairs in 52 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.1052; the observed delta is below that size, so a null result here is not evidence of no effect.

## Noise: rerun flip and harness flip per model

Rerun flip: how often two attempts of the same harness disagree on a task. Harness flip: how often one attempt each of two harnesses disagree. Harness flip above rerun flip is disagreement the harness adds.

| Model | Rerun flip [95% CI] (tasks) | Harness flip [95% CI] (tasks) | Harness minus rerun |
|---|---|---|---|
| Opus 5.5 | 10.3% [3.8%, 16.7%] (52) | n/a | n/a |
| GPT-6.1 Sol | 7.7% [2.6%, 14.1%] (52) | n/a | n/a |
| particle-1 | 23.1% [15.4%, 32.1%] (52) | n/a | n/a |
| DeepSeek-V4.1-Flash-1017 | 26.3% [17.3%, 35.9%] (52) | n/a | n/a |

## Drift: home cell attempt 2 minus attempt 1

Attempt 2 of each home cell runs interleaved with the main stage. Flagged when the difference is larger than the preregistered threshold (+10.0 points).

| Model | Home cell | Attempt 1 / attempt 2 | Difference [95% CI] | Tasks | Flag |
|---|---|---|---|---|---|
| Opus 5.5 | opus-hermes | 78.8% / 76.9% | -1.9 [-11.5, +7.7] | 52 | within threshold |
| GPT-6.1 Sol | sol-hermes | 84.3% / 86.3% | +2.0 [-5.9, +9.8] | 51 | within threshold |
| particle-1 | particle-hermes | 59.6% / 53.8% | -5.8 [-17.3, +5.8] | 52 | within threshold |
| DeepSeek-V4.1-Flash-1017 | deepseek-hermes | 68.1% / 59.6% | -8.5 [-23.4, +6.4] | 47 | within threshold |

## Reliability and exclusions per cell

| Cell | k | pass^k [95% CI] | pass@k [95% CI] | Rerun flip [95% CI] | Tasks / scored trials | Excluded (model / infra / exam) | Harness errors as fails | Lookups as fails | Cap stops | Unstarted | USD total |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Hermes | 3 | 68.6% [54.9%, 80.4%] | 84.3% [74.5%, 94.1%] | 10.3% [3.8%, 16.7%] | 52 / 155 | 1 / 0 / 0 | 15 | 0 | 1 | 0 | $97.3647 metered + $3.1739 reserved |
| OpenClaw | 3 | 71.2% [57.7%, 82.7%] | 82.7% [71.2%, 92.3%] | 7.7% [2.6%, 14.1%] | 52 / 156 | 0 / 0 / 0 | 15 | 0 | 0 | 0 | $99.6274 metered + $0.0000 reserved |
| Pi | 3 | 69.2% [55.8%, 80.8%] | 86.5% [76.9%, 96.2%] | 11.5% [5.1%, 19.2%] | 52 / 156 | 0 / 0 / 0 | 2 | 0 | 0 | 0 | $68.6161 metered + $0.0000 reserved |
| Hermes | 3 | 76.1% [63.0%, 87.0%] | 89.1% [80.4%, 97.8%] | 7.7% [2.6%, 14.1%] | 52 / 150 | 4 / 2 / 0 | 3 | 0 | 4 | 0 | $48.7782 metered + $4.2474 reserved |
| OpenClaw | 3 | 68.6% [54.9%, 80.4%] | 84.3% [74.5%, 94.1%] | 10.3% [3.8%, 16.7%] | 52 / 155 | 0 / 1 / 0 | 4 | 0 | 0 | 0 | $57.8890 metered + $13.0683 reserved |
| Pi | 3 | 72.5% [60.8%, 84.3%] | 88.2% [78.4%, 96.1%] | 10.3% [3.8%, 16.7%] | 52 / 155 | 1 / 0 / 0 | 0 | 0 | 1 | 0 | $27.4231 metered + $2.5991 reserved |
| Hermes | 3 | 40.4% [26.9%, 53.8%] | 75.0% [63.5%, 86.5%] | 23.1% [15.4%, 32.1%] | 52 / 156 | 0 / 0 / 0 | 2 | 0 | 0 | 0 | $32.6133 metered + $0.0000 reserved |
| OpenClaw | 3 | 33.3% [21.6%, 47.1%] | 78.4% [66.7%, 88.2%] | 29.5% [20.5%, 38.5%] | 52 / 155 | 1 / 0 / 0 | 2 | 0 | 1 | 0 | $29.0397 metered + $0.0000 reserved |
| Pi | 3 | 36.5% [23.1%, 50.0%] | 78.8% [67.3%, 88.5%] | 28.2% [19.2%, 37.2%] | 52 / 156 | 0 / 0 / 0 | 1 | 1 | 0 | 0 | $11.7111 metered + $0.4609 reserved |
| Hermes | 3 | 40.4% [27.7%, 55.3%] | 80.9% [68.1%, 91.5%] | 26.3% [17.3%, 35.9%] | 52 / 151 | 0 / 5 / 0 | 2 | 0 | 0 | 0 | $16.4941 metered + $1.3018 reserved |
| OpenClaw | 3 | 47.1% [33.3%, 60.8%] | 78.4% [66.7%, 88.2%] | 22.4% [14.1%, 31.4%] | 52 / 155 | 0 / 1 / 0 | 1 | 5 | 0 | 0 | $14.3569 metered + $4.2996 reserved |
| Pi | 3 | 53.8% [40.4%, 67.3%] | 86.5% [76.9%, 94.2%] | 21.8% [12.8%, 30.8%] | 52 / 156 | 0 / 0 / 0 | 0 | 10 | 0 | 0 | $9.0112 metered + $0.0000 reserved |
| DeepSeek Harness | 3 | 46.2% [32.7%, 59.6%] | 78.8% [67.3%, 88.5%] | 21.8% [14.1%, 30.8%] | 52 / 156 | 0 / 0 / 0 | 3 | 16 | 0 | 0 | $10.9205 metered + $0.2252 reserved |
| DeepSeek Harness | 3 | 73.1% [61.5%, 84.6%] | 84.6% [75.0%, 94.2%] | 7.7% [2.6%, 14.1%] | 52 / 156 | 0 / 0 / 0 | 15 | 0 | 0 | 0 | $87.6815 metered + $0.0000 reserved |
| DeepSeek Harness | 3 | 36.5% [23.1%, 50.0%] | 84.6% [75.0%, 94.2%] | 32.1% [23.1%, 41.0%] | 52 / 156 | 0 / 0 / 0 | 29 | 0 | 0 | 0 | $124.6622 metered + $25.5565 reserved |
| DeepSeek Harness | 3 | 40.4% [26.9%, 53.8%] | 78.8% [67.3%, 88.5%] | 25.6% [16.7%, 34.6%] | 52 / 156 | 0 / 0 / 0 | 3 | 2 | 0 | 0 | $22.9736 metered + $0.1580 reserved |

## Model swap: particle against opus, sol in the same harnesses

d is frontier minus particle pass per task, paired within a harness; a primary call pools the harnesses that ran both models, each harness weighted equally. Non-inferiority: particle minus frontier above -10 points. Superiority: frontier minus particle above 0. Holm per test across the primary family (codegen/opus, codegen/sol, personal-brain/opus, personal-brain/sol, company-brain/opus, company-brain/sol; not in this run, counted as p = 1: personal-brain/opus, personal-brain/sol, company-brain/opus, company-brain/sol), and across harnesses within each use case and frontier model for the secondary calls. Clusters: task. Alpha 0.05, seed 7, 10000 draws, at least 10 clusters to test.

### Primary calls (pooled across harnesses)

| Call | Harnesses | Tasks / pairs / clusters | Attempts (particle / frontier) | particle / frontier task mean | d [95% CI] | particle worse / better / tied | Informative pairs | Non-inferiority p (Holm) | Superiority p (Holm) | Label |
|---|---|---|---|---|---|---|---|---|---|---|
| codegen/opus | dsh, hermes, openclaw, pi | 52 / 208 / 52 | 623 / 623 | 58.0% / 78.0% | +20.0 [+9.6, +30.1] | 96 / 24 / 88 | 125 (60.1%) | 0.9696 (1.0000) | 0.0003 (0.0015) | **frontier better** |
| codegen/sol | dsh, hermes, openclaw, pi | 52 / 208 / 52 | 623 / 616 | 58.0% / 76.1% | +18.1 [+8.2, +28.0] | 86 / 33 / 89 | 131 (63.0%) | 0.9433 (1.0000) | 0.0001 (0.0006) | **frontier better** |

Cost per solved task: each arm's trial records' usage.usd over every trial of the paired tasks (excluded ones included), over scored passes; the trial-record figure, not the proxy-log cell totals.

| Call | particle cost per solved task [95% CI] | Frontier cost per solved task [95% CI] | particle to frontier cost ratio [95% CI] | pass^k per cell [95% CI] | Leak rate particle / frontier, difference [95% CI] |
|---|---|---|---|---|---|
| codegen/opus | $0.2686 [$0.1854, $0.3752] | $0.7335 [$0.4750, $1.0517] | 0.37x [0.28x, 0.50x] | particle-dsh k=3: 40.4% [26.9%, 53.8%] (52 tasks)<br>opus-dsh k=3: 73.1% [61.5%, 84.6%] (52 tasks)<br>particle-hermes k=3: 40.4% [26.9%, 53.8%] (52 tasks)<br>opus-hermes k=3: 68.6% [54.9%, 80.4%] (51 tasks, 1 with fewer attempts left out)<br>particle-openclaw k=3: 33.3% [21.6%, 47.1%] (51 tasks, 1 with fewer attempts left out)<br>opus-openclaw k=3: 71.2% [57.7%, 82.7%] (52 tasks)<br>particle-pi k=3: 36.5% [23.1%, 50.0%] (52 tasks)<br>opus-pi k=3: 69.2% [55.8%, 80.8%] (52 tasks) | n/a |
| codegen/sol | $0.2686 [$0.1854, $0.3752] | $0.6501 [$0.4783, $0.8796] | 0.41x [0.29x, 0.58x] | particle-dsh k=3: 40.4% [26.9%, 53.8%] (52 tasks)<br>sol-dsh k=3: 36.5% [23.1%, 50.0%] (52 tasks)<br>particle-hermes k=3: 40.4% [26.9%, 53.8%] (52 tasks)<br>sol-hermes k=3: 76.1% [63.0%, 87.0%] (46 tasks, 6 with fewer attempts left out)<br>particle-openclaw k=3: 33.3% [21.6%, 47.1%] (51 tasks, 1 with fewer attempts left out)<br>sol-openclaw k=3: 68.6% [54.9%, 80.4%] (51 tasks, 1 with fewer attempts left out)<br>particle-pi k=3: 36.5% [23.1%, 50.0%] (52 tasks)<br>sol-pi k=3: 72.5% [60.8%, 84.3%] (51 tasks, 1 with fewer attempts left out) | n/a |

### Secondary calls (one harness)

| Call | Harnesses | Tasks / pairs / clusters | Attempts (particle / frontier) | particle / frontier task mean | d [95% CI] | particle worse / better / tied | Informative pairs | Non-inferiority p (Holm) | Superiority p (Holm) | Label |
|---|---|---|---|---|---|---|---|---|---|---|
| codegen/opus/dsh | dsh | 52 / 52 / 52 | 156 / 156 | 60.3% / 79.5% | +19.2 [+6.4, +32.1] | 26 / 7 / 19 | 33 (63.5%) | 0.9239 (1.0000) | 0.0025 (0.0042) | **frontier better** |
| codegen/opus/hermes | hermes | 52 / 52 / 52 | 156 / 155 | 55.8% / 76.9% | +21.2 [+9.0, +33.3] | 22 / 6 / 24 | 30 (57.7%) | 0.9632 (1.0000) | 0.0013 (0.0039) | **frontier better** |
| codegen/opus/openclaw | openclaw | 52 / 52 / 52 | 155 / 156 | 57.7% / 76.3% | +18.6 [+6.4, +30.1] | 23 / 6 / 23 | 31 (59.6%) | 0.9230 (1.0000) | 0.0021 (0.0042) | **frontier better** |
| codegen/opus/pi | pi | 52 / 52 / 52 | 156 / 156 | 58.3% / 79.5% | +21.2 [+10.3, +32.1] | 25 / 5 / 22 | 31 (59.6%) | 0.9785 (1.0000) | 0.0005 (0.0020) | **frontier better** |
| codegen/sol/dsh | dsh | 52 / 52 / 52 | 156 / 156 | 60.3% / 62.8% | +2.6 [-9.0, +14.1] | 15 / 15 / 22 | 36 (69.2%) | 0.1037 (0.4148) | 0.3842 (0.3842) | **can't tell** (MDD at 80% power: 16.8 points) |
| codegen/sol/hermes | hermes | 52 / 52 / 52 | 156 / 150 | 55.8% / 83.3% | +27.6 [+14.7, +40.4] | 24 / 6 / 22 | 31 (59.6%) | 0.9963 (1.0000) | 0.0003 (0.0009) | **frontier better** |
| codegen/sol/openclaw | openclaw | 52 / 52 / 52 | 155 / 155 | 57.7% / 77.6% | +19.9 [+9.0, +30.8] | 22 / 6 / 24 | 31 (59.6%) | 0.9601 (1.0000) | 0.0007 (0.0014) | **frontier better** |
| codegen/sol/pi | pi | 52 / 52 / 52 | 156 / 155 | 58.3% / 80.8% | +22.4 [+10.9, +34.0] | 25 / 6 / 21 | 33 (63.5%) | 0.9850 (1.0000) | 0.0001 (0.0004) | **frontier better** |

Cost per solved task: each arm's trial records' usage.usd over every trial of the paired tasks (excluded ones included), over scored passes; the trial-record figure, not the proxy-log cell totals.

| Call | particle cost per solved task [95% CI] | Frontier cost per solved task [95% CI] | particle to frontier cost ratio [95% CI] | pass^k per cell [95% CI] | Leak rate particle / frontier, difference [95% CI] |
|---|---|---|---|---|---|
| codegen/opus/dsh | $0.2461 [$0.1673, $0.3476] | $0.7071 [$0.4387, $1.0421] | 0.35x [0.26x, 0.50x] | particle-dsh k=3: 40.4% [26.9%, 53.8%] (52 tasks)<br>opus-dsh k=3: 73.1% [61.5%, 84.6%] (52 tasks) | n/a |
| codegen/opus/hermes | $0.3749 [$0.2283, $0.5821] | $0.8449 [$0.5037, $1.3589] | 0.44x [0.28x, 0.71x] | particle-hermes k=3: 40.4% [26.9%, 53.8%] (52 tasks)<br>opus-hermes k=3: 68.6% [54.9%, 80.4%] (51 tasks, 1 with fewer attempts left out) | n/a |
| codegen/opus/openclaw | $0.3263 [$0.2102, $0.4849] | $0.8372 [$0.5539, $1.1911] | 0.39x [0.28x, 0.56x] | particle-openclaw k=3: 33.3% [21.6%, 47.1%] (51 tasks, 1 with fewer attempts left out)<br>opus-openclaw k=3: 71.2% [57.7%, 82.7%] (52 tasks) | n/a |
| codegen/opus/pi | $0.1338 [$0.0877, $0.1981] | $0.5534 [$0.3363, $0.8153] | 0.24x [0.17x, 0.35x] | particle-pi k=3: 36.5% [23.1%, 50.0%] (52 tasks)<br>opus-pi k=3: 69.2% [55.8%, 80.8%] (52 tasks) | n/a |
| codegen/sol/dsh | $0.2461 [$0.1673, $0.3476] | $1.5328 [$1.0618, $2.1828] | 0.16x [0.11x, 0.24x] | particle-dsh k=3: 40.4% [26.9%, 53.8%] (52 tasks)<br>sol-dsh k=3: 36.5% [23.1%, 50.0%] (52 tasks) | n/a |
| codegen/sol/hermes | $0.3749 [$0.2283, $0.5821] | $0.4242 [$0.3077, $0.5732] | 0.88x [0.55x, 1.36x] | particle-hermes k=3: 40.4% [26.9%, 53.8%] (52 tasks)<br>sol-hermes k=3: 76.1% [63.0%, 87.0%] (46 tasks, 6 with fewer attempts left out) | n/a |
| codegen/sol/openclaw | $0.3263 [$0.2102, $0.4849] | $0.5913 [$0.3821, $0.9178] | 0.55x [0.31x, 0.94x] | particle-openclaw k=3: 33.3% [21.6%, 47.1%] (51 tasks, 1 with fewer attempts left out)<br>sol-openclaw k=3: 68.6% [54.9%, 80.4%] (51 tasks, 1 with fewer attempts left out) | n/a |
| codegen/sol/pi | $0.1338 [$0.0877, $0.1981] | $0.2402 [$0.1744, $0.3248] | 0.56x [0.37x, 0.80x] | particle-pi k=3: 36.5% [23.1%, 50.0%] (52 tasks)<br>sol-pi k=3: 72.5% [60.8%, 84.3%] (51 tasks, 1 with fewer attempts left out) | n/a |

## Low-cost swap: DeepSeek-V4.1-Flash-1017 against particle-1 in the same harnesses

DeepSeek-V4.1-Flash-1017 is a low-cost model, not a frontier model. d is DeepSeek-V4.1-Flash-1017 minus particle-1 pass per task, paired within a harness; a call pools the harnesses of its use case that ran both models, each weighted equally, and leaves out dsh, reported beside it. Superiority each way (exact one-sided cluster sign-flip), Holm over 6 calls (codegen/DeepSeek-V4.1-Flash-1017 better, codegen/particle-1 better, personal-brain/DeepSeek-V4.1-Flash-1017 better, personal-brain/particle-1 better, company-brain/DeepSeek-V4.1-Flash-1017 better, company-brain/particle-1 better). Within 10 points: two one-sided bootstrap tests at -10 and +10 points, p the larger, Holm over 3 calls (codegen/within, personal-brain/within, company-brain/within); not in this run, counted as p = 1: personal-brain, company-brain. Clusters: task. Alpha 0.05, seed 7, 10000 draws, at least 10 clusters to test.

| Use case | Harnesses | Tasks / pairs / clusters | Attempts (DeepSeek-V4.1-Flash-1017 / particle-1) | DeepSeek-V4.1-Flash-1017 / particle-1 task mean | d [95% CI] | DeepSeek-V4.1-Flash-1017 worse / better / tied | Informative pairs | DeepSeek-V4.1-Flash-1017 better p (Holm) | particle-1 better p (Holm) | Within 10 points p (Holm) | Label |
|---|---|---|---|---|---|---|---|---|---|---|---|
| codegen | hermes, openclaw, pi | 52 / 156 / 52 | 462 / 467 | 65.2% / 57.3% | +7.9 [+2.8, +13.6] | 27 / 51 / 78 | 90 (57.7%) | 0.0021 (0.0126) | 1.0000 (1.0000) | 0.2198 (0.6593) | **DeepSeek-V4.1-Flash-1017 better** |

### Beside the calls (descriptive, no test)

| Use case | Comparison | Harnesses | Tasks / pairs / clusters | Task means | Difference [95% CI] |
|---|---|---|---|---|---|
| codegen | dsh (left out of the pool): DeepSeek-V4.1-Flash-1017 minus particle-1 | dsh | 52 / 52 / 52 | 65.4% / 60.3% | +5.1 [-2.6, +12.8] |
| codegen | opus minus DeepSeek-V4.1-Flash-1017 | hermes, openclaw, pi | 52 / 156 / 52 | 77.6% / 65.2% | +12.4 [+3.0, +21.8] |
| codegen | sol minus DeepSeek-V4.1-Flash-1017 | hermes, openclaw, pi | 52 / 156 / 52 | 80.6% / 65.2% | +15.4 [+6.5, +24.5] |

### Cost per solved task, one basis

Each trial's tokens times the peak list rates of runner/pricing/prices-2026-11-08.json (dated 2026-11-08, sha256 f113914c2c75), USD per million tokens: DeepSeek-V4.1-Flash-1017 (openrouter:deepseek/deepseek-v4.1-flash-1017): input $0.3, cache read $0.006, cache write none (bills as input), output $1.2; particle-1 (particle:particle-1): input $0.25, cache read $0.03, cache write none (bills as input), output $1. Uncached input is usage.input_tokens minus cache reads and writes. Every trial of the paired tasks counts, excluded ones included, over scored passes. The ratio is particle-1 over DeepSeek-V4.1-Flash-1017.

| Use case | DeepSeek-V4.1-Flash-1017 cost per solved task [95% CI] | particle-1 cost per solved task [95% CI] | particle-1 to DeepSeek-V4.1-Flash-1017 cost ratio [95% CI] | Trials priced (DeepSeek-V4.1-Flash-1017 / particle-1) |
|---|---|---|---|---|
| codegen | 22 of 468 trial(s) lack the token counts, so no cost per solved task | 2 of 468 trial(s) lack the token counts, so no cost per solved task | not computed: trial records lack usage; usage.unpriced: tokens of requests charged their reservation | 446 of 468 / 466 of 468 |

**Fields the trial records lack for the token basis:**

- codegen, DeepSeek-V4.1-Flash-1017: usage (1 trial(s)); usage.unpriced: tokens of requests charged their reservation (21 trial(s))
- codegen, particle-1: usage.unpriced: tokens of requests charged their reservation (2 trial(s))
