# Model comparison

Pass rate is the task mean with a task bootstrap 95% interval. Cost per solve is recorded USD at list price over scored passes. Wall time is per scored trial, contended (4 at a time per VM). A trial that hit its time limit is a fail whatever its grade.

| Arm | Pass rate [95%] | Passes / scored trials | Tasks | Excluded | Cost per solve [95%] | Median s | p90 s | Rerun flip | pass^2 |
|---|---|---|---|---|---|---|---|---|---|
| Fable 5.2 | 75.0% [63.5%, 85.6%] | 78 / 104 | 52 | 0 | $2.15 [$1.35, $3.18] | 381 | 1915 | 7.7% | 71.2% |
| Fable 5.1 | 72.5% [61.8%, 82.4%] | 73 / 101 | 51 | 1 | $2.25 [$1.52, $3.20] | 368 | 1381 | 20.0% | 62.0% |
| Opus 5.5 | 88.5% [79.8%, 95.2%] | 90 / 102 | 52 | 2 | $0.62 [$0.42, $0.87] | 292 | 1430 | 8.0% | 84.0% |

| Pair | Difference, points [95%] | Tasks paired | Lower / same / higher | Cost per solve ratio [95%] | Reading | MDD 80% |
|---|---|---|---|---|---|---|
| Fable 5.2 minus Fable 5.1 | +2.0 [-10.8, +14.7] | 51 | 10 / 30 / 11 | 0.84x [0.64x, 1.09x] | no measurable difference | +18.0 |
| Fable 5.2 minus Opus 5.5 | -13.5 [-22.1, -5.8] | 52 | 11 / 40 / 1 | 3.47x [2.70x, 4.42x] | lower | +12.2 |
| Fable 5.1 minus Opus 5.5 (descriptive) | -15.7 [-25.5, -5.9] | 51 | 14 / 34 / 3 | 3.86x [3.19x, 4.69x] | lower | +14.4 |

- Fable 5.2 lower than Fable 5.1 on: adaptive-rejection-sampler, cobol-modernization, dna-insert, feal-differential-cryptanalysis, feal-linear-cryptanalysis, overfull-hbox, pytorch-model-cli, query-optimize, torch-pipeline-parallelism, video-processing. Higher on: chess-best-move, compile-compcert, extract-moves-from-video, install-windows-3.11, mteb-retrieve, raman-fitting, sanitize-git-repo, schemelike-metacircular-eval, torch-tensor-parallelism, train-fasttext, write-compressor.
- Fable 5.2 lower than Opus 5.5 on: adaptive-rejection-sampler, cobol-modernization, configure-git-webserver, feal-differential-cryptanalysis, feal-linear-cryptanalysis, filter-js-from-html, overfull-hbox, pytorch-model-cli, query-optimize, torch-pipeline-parallelism, video-processing. Higher on: mcmc-sampling-stan.
- Fable 5.1 lower than Opus 5.5 on: chess-best-move, compile-compcert, configure-git-webserver, extract-moves-from-video, filter-js-from-html, install-windows-3.11, mteb-retrieve, pytorch-model-cli, raman-fitting, sanitize-git-repo, schemelike-metacircular-eval, torch-tensor-parallelism, train-fasttext, write-compressor. Higher on: dna-insert, mcmc-sampling-stan, query-optimize.

- Terminations per arm: Fable 5.2 {"timeout":9,"completed":87,"harness_error":8}; Fable 5.1 {"completed":85,"harness_error":7,"timeout":9,"infra_error":1}; Opus 5.5 {"completed":93,"harness_error":6,"model_error":2,"timeout":3}
