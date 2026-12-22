# Model comparison (subset of 49 tasks)

Pass rate is the task mean with a task bootstrap 95% interval. Cost per solve is recorded USD at list price over scored passes. Wall time is per scored trial, contended (4 at a time per VM). A trial that hit its time limit is a fail whatever its grade.

| Arm | Pass rate [95%] | Passes / scored trials | Tasks | Excluded | Cost per solve [95%] | Median s | p90 s | Rerun flip | pass^2 |
|---|---|---|---|---|---|---|---|---|---|
| Fable 5.2 | 73.5% [61.2%, 84.7%] | 72 / 98 | 49 | 0 | $1.87 [$1.21, $2.76] | 372 | 1691 | 8.2% | 69.4% |
| Fable 5.1 | 72.4% [61.2%, 82.7%] | 71 / 98 | 49 | 0 | $2.18 [$1.43, $3.18] | 367 | 1381 | 22.4% | 61.2% |
| Opus 5.5 | 87.8% [78.6%, 94.9%] | 86 / 98 | 49 | 0 | $0.55 [$0.37, $0.78] | 277 | 1321 | 8.2% | 83.7% |

| Pair | Difference, points [95%] | Tasks paired | Lower / same / higher | Cost per solve ratio [95%] | Reading | MDD 80% |
|---|---|---|---|---|---|---|
| Fable 5.2 minus Fable 5.1 | +1.0 [-11.2, +13.3] | 49 | 10 / 28 / 11 | 0.86x [0.65x, 1.12x] | no measurable difference | +18.0 |
| Fable 5.2 minus Opus 5.5 | -14.3 [-23.5, -6.1] | 49 | 11 / 37 / 1 | 3.40x [2.68x, 4.37x] | lower | +12.9 |
| Fable 5.1 minus Opus 5.5 (descriptive) | -15.3 [-25.5, -6.1] | 49 | 14 / 32 / 3 | 3.96x [3.26x, 4.85x] | lower | +14.3 |

- Fable 5.2 lower than Fable 5.1 on: adaptive-rejection-sampler, cobol-modernization, dna-insert, feal-differential-cryptanalysis, feal-linear-cryptanalysis, overfull-hbox, pytorch-model-cli, query-optimize, torch-pipeline-parallelism, video-processing. Higher on: caffe-cifar-10, chess-best-move, compile-compcert, install-windows-3.11, mteb-retrieve, raman-fitting, sanitize-git-repo, schemelike-metacircular-eval, torch-tensor-parallelism, train-fasttext, write-compressor.
- Fable 5.2 lower than Opus 5.5 on: adaptive-rejection-sampler, cobol-modernization, configure-git-webserver, feal-differential-cryptanalysis, feal-linear-cryptanalysis, filter-js-from-html, overfull-hbox, pytorch-model-cli, query-optimize, torch-pipeline-parallelism, video-processing. Higher on: mcmc-sampling-stan.
- Fable 5.1 lower than Opus 5.5 on: caffe-cifar-10, chess-best-move, compile-compcert, configure-git-webserver, filter-js-from-html, install-windows-3.11, mteb-retrieve, pytorch-model-cli, raman-fitting, sanitize-git-repo, schemelike-metacircular-eval, torch-tensor-parallelism, train-fasttext, write-compressor. Higher on: dna-insert, mcmc-sampling-stan, query-optimize.

- Terminations per arm: Fable 5.2 {"timeout":9,"completed":81,"harness_error":8}; Fable 5.1 {"completed":83,"harness_error":8,"timeout":7}; Opus 5.5 {"completed":89,"harness_error":6,"timeout":3}
