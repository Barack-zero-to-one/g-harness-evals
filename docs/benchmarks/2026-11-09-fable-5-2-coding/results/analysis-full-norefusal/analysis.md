# Model comparison

Pass rate is the task mean with a task bootstrap 95% interval. Cost per solve is recorded USD at list price over scored passes. Wall time is per scored trial, contended (4 at a time per VM). A trial that hit its time limit is a fail whatever its grade.

| Arm | Pass rate [95%] | Passes / scored trials | Tasks | Excluded | Cost per solve [95%] | Median s | p90 s | Rerun flip | pass^2 |
|---|---|---|---|---|---|---|---|---|---|
| Fable 5.2 | 79.6% [68.4%, 89.8%] | 78 / 98 | 49 | 0 | $2.14 [$1.35, $3.21] | 401 | 1923 | 8.2% | 75.5% |
| Fable 5.1 | 74.0% [63.0%, 84.0%] | 73 / 98 | 50 | 1 | $2.30 [$1.55, $3.32] | 404 | 1765 | 20.8% | 64.6% |
| Opus 5.5 | 93.9% [87.8%, 99.0%] | 90 / 96 | 49 | 2 | $0.61 [$0.42, $0.87] | 309 | 1511 | 8.5% | 89.4% |

| Pair | Difference, points [95%] | Tasks paired | Lower / same / higher | Cost per solve ratio [95%] | Reading | MDD 80% |
|---|---|---|---|---|---|---|
| Fable 5.2 minus Fable 5.1 | +6.1 [-8.2, +19.4] | 49 | 9 / 27 / 13 | 0.92x [0.67x, 1.25x] | no measurable difference | +19.4 |
| Fable 5.2 minus Opus 5.5 | -14.3 [-23.5, -6.1] | 49 | 11 / 37 / 1 | 3.49x [2.72x, 4.43x] | lower | +12.9 |
| Fable 5.1 minus Opus 5.5 (descriptive) | -20.4 [-31.6, -10.2] | 49 | 16 / 31 / 2 | 3.78x [3.12x, 4.64x] | lower | +15.2 |

- Fable 5.2 lower than Fable 5.1 on: adaptive-rejection-sampler, cobol-modernization, feal-differential-cryptanalysis, feal-linear-cryptanalysis, overfull-hbox, pytorch-model-cli, query-optimize, torch-pipeline-parallelism, video-processing. Higher on: caffe-cifar-10, chess-best-move, compile-compcert, extract-moves-from-video, install-windows-3.11, mteb-retrieve, raman-fitting, sanitize-git-repo, schemelike-metacircular-eval, torch-tensor-parallelism, train-fasttext, winning-avg-corewars, write-compressor.
- Fable 5.2 lower than Opus 5.5 on: adaptive-rejection-sampler, cobol-modernization, configure-git-webserver, feal-differential-cryptanalysis, feal-linear-cryptanalysis, filter-js-from-html, overfull-hbox, pytorch-model-cli, query-optimize, torch-pipeline-parallelism, video-processing. Higher on: mcmc-sampling-stan.
- Fable 5.1 lower than Opus 5.5 on: caffe-cifar-10, chess-best-move, compile-compcert, configure-git-webserver, extract-moves-from-video, filter-js-from-html, install-windows-3.11, mteb-retrieve, pytorch-model-cli, raman-fitting, sanitize-git-repo, schemelike-metacircular-eval, torch-tensor-parallelism, train-fasttext, winning-avg-corewars, write-compressor. Higher on: mcmc-sampling-stan, query-optimize.

- Terminations per arm: Fable 5.2 {"timeout":9,"completed":87,"harness_error":2}; Fable 5.1 {"completed":85,"harness_error":4,"timeout":9,"infra_error":1}; Opus 5.5 {"completed":93,"model_error":2,"timeout":3}
