# Model comparison

Pass rate is the task mean with a task bootstrap 95% interval. Cost per solve is recorded USD at list price over scored passes. Wall time is per scored trial, contended (4 at a time per VM). A trial that hit its time limit is a fail whatever its grade.

| Arm | Pass rate [95%] | Passes / scored trials | Tasks | Excluded | Cost per solve [95%] | Median s | p90 s | Rerun flip | pass^2 |
|---|---|---|---|---|---|---|---|---|---|
| Fable 5.2 | 75.0% [63.5%, 85.6%] | 78 / 104 | 52 | 0 | $2.11 [$1.33, $3.12] | 381 | 1915 | 7.7% | 71.2% |
| Fable 5.1 | 70.2% [59.6%, 80.8%] | 73 / 103 | 52 | 1 | $2.32 [$1.57, $3.31] | 373 | 1583 | 21.6% | 60.8% |
| Opus 5.5 | 88.5% [79.8%, 95.2%] | 90 / 102 | 52 | 2 | $0.62 [$0.42, $0.87] | 292 | 1430 | 8.0% | 84.0% |

| Pair | Difference, points [95%] | Tasks paired | Lower / same / higher | Cost per solve ratio [95%] | Reading | MDD 80% |
|---|---|---|---|---|---|---|
| Fable 5.2 minus Fable 5.1 | +4.8 [-7.7, +17.3] | 52 | 10 / 29 / 13 | 0.91x [0.66x, 1.24x] | no measurable difference | +18.6 |
| Fable 5.2 minus Opus 5.5 | -13.5 [-22.1, -5.8] | 52 | 11 / 40 / 1 | 3.42x [2.65x, 4.34x] | lower | +12.2 |
| Fable 5.1 minus Opus 5.5 (descriptive) | -18.3 [-28.8, -8.7] | 52 | 16 / 33 / 3 | 3.76x [3.11x, 4.60x] | lower | +14.9 |

- Fable 5.2 lower than Fable 5.1 on: adaptive-rejection-sampler, cobol-modernization, dna-insert, feal-differential-cryptanalysis, feal-linear-cryptanalysis, overfull-hbox, pytorch-model-cli, query-optimize, torch-pipeline-parallelism, video-processing. Higher on: caffe-cifar-10, chess-best-move, compile-compcert, extract-moves-from-video, install-windows-3.11, mteb-retrieve, raman-fitting, sanitize-git-repo, schemelike-metacircular-eval, torch-tensor-parallelism, train-fasttext, winning-avg-corewars, write-compressor.
- Fable 5.2 lower than Opus 5.5 on: adaptive-rejection-sampler, cobol-modernization, configure-git-webserver, feal-differential-cryptanalysis, feal-linear-cryptanalysis, filter-js-from-html, overfull-hbox, pytorch-model-cli, query-optimize, torch-pipeline-parallelism, video-processing. Higher on: mcmc-sampling-stan.
- Fable 5.1 lower than Opus 5.5 on: caffe-cifar-10, chess-best-move, compile-compcert, configure-git-webserver, extract-moves-from-video, filter-js-from-html, install-windows-3.11, mteb-retrieve, pytorch-model-cli, raman-fitting, sanitize-git-repo, schemelike-metacircular-eval, torch-tensor-parallelism, train-fasttext, winning-avg-corewars, write-compressor. Higher on: dna-insert, mcmc-sampling-stan, query-optimize.

- Terminations per arm: Fable 5.2 {"timeout":9,"completed":87,"harness_error":8}; Fable 5.1 {"completed":85,"harness_error":9,"timeout":9,"infra_error":1}; Opus 5.5 {"completed":93,"harness_error":6,"model_error":2,"timeout":3}
