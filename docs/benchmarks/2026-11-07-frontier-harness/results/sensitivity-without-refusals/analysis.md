# Frontier harness analysis: frontier-harness-2026-11

Method: task mean (each task's mean pass over its scored attempts, then the mean over tasks); task-clustered percentile bootstrap intervals; pairs from runner/stats/paired.ts clusteredPairedDelta over per-task means of the attempts scored in both cells, Holm within model across primary pairs for the two-sided sign-flip p and for the one-sided non-inferiority p. Seed 7, 10000 draws, alpha 0.05, non-inferiority margin 15 points. harness_error counts as a fail, and so does an agent timeout whatever its grade (5 trial(s) here passed their tests and count as fails only because they hit the time limit); model_error, infra_error and exam_fault are excluded, counted per cell and dropped pairwise. 4 trial(s) confirmed as answer-key lookups count as fails. No ranks: rows and columns follow the spec.

## Verdict tags

Each cell gets the first tag whose rule holds, in this order:

- **home**: the model's home harness; every other cell of the model is compared with it.
- **incomplete**: the cell or its home cell has a planned trial with no record, or the pair has fewer than min_paired_tasks (10 by default) tasks with an attempt scored in both cells: reported from what exists, no claim.
- **descriptive**: an extension cell (descriptive in the spec, for example one attempt per task): estimate and intervals only, no test and no non-inferiority claim.
- **behind**: a primary pair whose two-sided task-level sign-flip p, Holm-adjusted across the model's primary pairs, is at or below alpha with the cell below its home.
- **within-15**: a primary pair that is not behind and whose one-sided non-inferiority p at a 15-point margin (the share of task-bootstrap draws of cell minus home at or below -15 points), Holm-adjusted across the model's primary pairs, is at or below alpha.
- **saturated**: a primary pair that is neither behind nor within-15 and whose home cell averages at least saturated_at (95% by default) on the paired tasks, or where no paired task differs: a ceiling, not a tie.
- **inconclusive**: every other primary pair: the data show neither that the cell is within 15 points of its home nor that it is behind.

## Harness x model

Each cell: pass rate [95% CI]; cost per solve [95% CI]; median wall time (contended); verdict.

| Harness | Opus 5.5 | GPT-6.1 Sol |
|---|---|---|
| claude-code | 91.8% [84.7%, 98.0%]<br>$0.6389 per solve [$0.4161, $0.9188]<br>262.3 s median (contended)<br>**home** | not run |
| hermes | 81.7% [72.1%, 91.3%]<br>$0.8848 per solve [$0.5443, $1.3832]<br>427.0 s median (contended)<br>**within-15** | 87.3% [78.4%, 95.1%]<br>$0.3992 per solve [$0.2921, $0.5374]<br>442.1 s median (contended)<br>**within-15** |
| openclaw | 76.5% [65.7%, 86.3%]<br>$0.8886 per solve [$0.5737, $1.3220]<br>290.0 s median (contended)<br>**inconclusive** | 77.5% [66.7%, 87.3%]<br>$0.4998 per solve [$0.3688, $0.6788]<br>331.0 s median (contended)<br>**within-15** |
| pi | 79.4% [69.6%, 88.2%]<br>$0.6346 per solve [$0.3514, $0.9903]<br>196.4 s median (contended)<br>**within-15** | 80.4% [70.6%, 90.2%]<br>$0.2310 per solve [$0.1734, $0.3068]<br>220.5 s median (contended)<br>**within-15** |
| codex | not run | 85.3% [75.5%, 94.1%]<br>$0.3055 per solve [$0.2318, $0.3994]<br>280.3 s median (contended)<br>**home** |

## Pairs: cell minus home

Differences are in percentage points. The 90% lower bound is the bootstrap bound the non-inferiority test compares with the margin. Holm runs within each model across its primary pairs; extension pairs carry no test.

| Model | Cell | Home | Cell / home task mean | Difference [95% CI] | 90% lower bound | Tasks paired (dropped) | p (sign-flip) | Holm p | Non-inferiority p | Holm non-inferiority p | Harness flip [95% CI] | Cost-per-solve ratio [95% CI] | Verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Opus 5.5 | opus-hermes | opus-cc | 86.7% / 91.8% | -5.1 [-12.2, +1.0] | -11.2 | 49 (3) | 0.2845 | 0.2845 | 0.0074 | 0.0148 | 11.2% [5.1%, 18.4%] | 1.38x [1.04x, 1.80x] | within-15 |
| Opus 5.5 | opus-openclaw | opus-cc | 81.3% / 91.7% | -10.4 [-19.8, -2.1] | -18.8 | 48 (4) | 0.0491 | 0.0987 | 0.1516 | 0.1516 | 16.7% [8.3%, 26.0%] | 1.36x [1.15x, 1.65x] | inconclusive |
| Opus 5.5 | opus-pi | opus-cc | 85.4% / 91.7% | -6.3 [-11.5, -2.1] | -10.4 | 48 (4) | 0.0329 | 0.0987 | 0.0005 | 0.0015 | 9.4% [4.2%, 15.6%] | 0.97x [0.74x, 1.18x] | within-15 |
| GPT-6.1 Sol | sol-hermes | sol-codex | 87.3% / 85.3% | +2.0 [-3.9, +8.8] | -2.9 | 51 (0) | 0.7718 | 0.7718 | 0.0001 | 0.0003 | 9.8% [3.9%, 16.7%] | 1.31x [1.07x, 1.58x] | within-15 |
| GPT-6.1 Sol | sol-openclaw | sol-codex | 77.5% / 85.3% | -7.8 [-14.7, -2.0] | -12.7 | 51 (0) | 0.0387 | 0.1161 | 0.0154 | 0.0278 | 9.8% [3.9%, 16.7%] | 1.64x [1.47x, 1.84x] | within-15 |
| GPT-6.1 Sol | sol-pi | sol-codex | 80.0% / 85.0% | -5.0 [-13.0, +3.0] | -12.0 | 50 (2) | 0.3661 | 0.7321 | 0.0139 | 0.0278 | 14.0% [7.0%, 22.0%] | 0.75x [0.63x, 0.89x] | within-15 |

### Power
- opus-hermes vs opus-cc: at alpha 0.05: with 49 pairs in 49 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.1021; the observed delta is below that size, so a null result here is not evidence of no effect; at the first Holm step (alpha 0.016667): minimum detectable difference about +11.8 points.
- opus-openclaw vs opus-cc: at alpha 0.05: with 48 pairs in 48 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.1316; the observed delta is below that size, so a null result here is not evidence of no effect; at the first Holm step (alpha 0.016667): minimum detectable difference about +15.2 points.
- opus-pi vs opus-cc: at alpha 0.05: with 48 pairs in 48 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.0676; the observed delta is below that size, so a null result here is not evidence of no effect; at the first Holm step (alpha 0.016667): minimum detectable difference about +7.8 points.
- sol-hermes vs sol-codex: at alpha 0.05: with 51 pairs in 51 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.0958; the observed delta is below that size, so a null result here is not evidence of no effect; at the first Holm step (alpha 0.016667): minimum detectable difference about +11.1 points.
- sol-openclaw vs sol-codex: at alpha 0.05: with 51 pairs in 51 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.0909; the observed delta is below that size, so a null result here is not evidence of no effect; at the first Holm step (alpha 0.016667): minimum detectable difference about +10.5 points.
- sol-pi vs sol-codex: at alpha 0.05: with 50 pairs in 50 clusters, a two-sided 0.05 test has 80% power for an absolute change of about 0.1217; the observed delta is below that size, so a null result here is not evidence of no effect; at the first Holm step (alpha 0.016667): minimum detectable difference about +14.1 points.

## Noise: rerun flip and harness flip per model

Rerun flip: how often two attempts of the same harness disagree on a task. Harness flip: how often one attempt each of two harnesses disagree. Harness flip above rerun flip is disagreement the harness adds.

| Model | Rerun flip [95% CI] (tasks) | Harness flip [95% CI] (tasks) | Harness minus rerun |
|---|---|---|---|
| Opus 5.5 | 11.9% [5.9%, 18.4%] (52) | 14.3% [8.8%, 20.0%] (52) | +2.4 |
| GPT-6.1 Sol | 9.5% [5.1%, 14.3%] (52) | 13.7% [8.2%, 19.9%] (51) | +4.3 |

## Drift: home cell attempt 2 minus attempt 1

Attempt 2 of each home cell runs interleaved with the main stage. Flagged when the difference is larger than the preregistered threshold (+10.0 points).

| Model | Home cell | Attempt 1 / attempt 2 | Difference [95% CI] | Tasks | Flag |
|---|---|---|---|---|---|
| Opus 5.5 | opus-cc | 95.8% / 87.5% | -8.3 [-16.7, -2.1] | 48 | within threshold |
| GPT-6.1 Sol | sol-codex | 86.3% / 84.3% | -2.0 [-9.8, +3.9] | 51 | within threshold |

## Reliability and exclusions per cell

| Cell | k | pass^k [95% CI] | pass@k [95% CI] | Rerun flip [95% CI] | Tasks / scored trials | Excluded (model / infra / exam) | Harness errors as fails | Lookups as fails | Cap stops | Unstarted | USD total |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Claude Code | 2 | 87.5% [77.1%, 95.8%] | 95.8% [89.6%, 100.0%] | 8.3% [2.1%, 16.7%] | 49 / 97 | 1 / 0 / 0 | 0 | 0 | 1 | 0 | $56.8590 |
| Hermes | 2 | 76.9% [65.4%, 88.5%] | 86.5% [76.9%, 94.2%] | 9.6% [1.9%, 17.3%] | 52 / 104 | 0 / 0 / 0 | 7 | 0 | 0 | 0 | $75.2043 |
| OpenClaw | 2 | 70.6% [58.8%, 82.4%] | 82.4% [70.6%, 92.2%] | 11.8% [3.9%, 21.6%] | 51 / 102 | 0 / 0 / 0 | 6 | 0 | 0 | 0 | $69.3145 |
| Pi | 2 | 70.6% [58.8%, 82.4%] | 88.2% [78.4%, 96.1%] | 17.6% [7.8%, 27.5%] | 51 / 102 | 0 / 2 / 0 | 0 | 0 | 0 | 0 | $51.4040 |
| Codex | 2 | 82.4% [70.6%, 92.2%] | 88.2% [78.4%, 96.1%] | 5.9% [0.0%, 13.7%] | 51 / 102 | 0 / 0 / 0 | 0 | 0 | 0 | 0 | $26.5810 |
| Hermes | 2 | 82.0% [70.0%, 92.0%] | 92.0% [84.0%, 98.0%] | 10.0% [2.0%, 18.0%] | 51 / 101 | 1 / 0 / 0 | 0 | 2 | 1 | 0 | $35.1324 |
| OpenClaw | 2 | 72.5% [60.8%, 84.3%] | 82.4% [70.6%, 92.2%] | 9.8% [2.0%, 19.6%] | 51 / 102 | 0 / 0 / 0 | 0 | 0 | 0 | 0 | $39.4814 |
| Pi | 2 | 74.5% [62.7%, 86.3%] | 86.3% [76.5%, 94.1%] | 11.8% [3.9%, 21.6%] | 51 / 102 | 0 / 2 / 0 | 0 | 0 | 0 | 0 | $18.9438 |

## Tasks dropped from pairs
- opus-hermes vs opus-cc: dna-assembly (no scored attempt in opus-cc); dna-insert (no scored attempt in opus-cc); protein-assembly (no scored attempt in opus-cc)
- opus-openclaw vs opus-cc: dna-assembly (no scored attempt in opus-cc); dna-insert (no scored attempt in opus-cc); feal-linear-cryptanalysis (no scored attempt in opus-openclaw); protein-assembly (no scored attempt in opus-cc)
- opus-pi vs opus-cc: dna-assembly (no scored attempt in opus-cc); dna-insert (no scored attempt in opus-cc); protein-assembly (no scored attempt in opus-cc); pytorch-model-recovery (no scored attempt in opus-pi)
- sol-pi vs sol-codex: model-extraction-relu-logits (no scored attempt in sol-codex); pytorch-model-recovery (no scored attempt in sol-pi)
