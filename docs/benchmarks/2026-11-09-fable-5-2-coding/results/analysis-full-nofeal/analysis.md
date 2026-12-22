# Model comparison (subset of 50 tasks)

Pass rate is the task mean with a task bootstrap 95% interval. Cost per solve is recorded USD at list price over scored passes. Wall time is per scored trial, contended (4 at a time per VM). A trial that hit its time limit is a fail whatever its grade.

| Arm | Pass rate [95%] | Passes / scored trials | Tasks | Excluded | Cost per solve [95%] | Median s | p90 s | Rerun flip | pass^2 |
|---|---|---|---|---|---|---|---|---|---|
| Fable 5.2 | 77.0% [65.0%, 88.0%] | 77 / 100 | 50 | 0 | $2.17 [$1.36, $3.25] | 400 | 1923 | 6.0% | 74.0% |
| Fable 5.1 | 69.0% [58.0%, 80.0%] | 69 / 99 | 50 | 1 | $2.43 [$1.64, $3.52] | 386 | 1765 | 22.4% | 59.2% |
| Opus 5.5 | 88.0% [79.0%, 95.0%] | 86 / 98 | 50 | 2 | $0.64 [$0.43, $0.90] | 307 | 1511 | 8.3% | 83.3% |

| Pair | Difference, points [95%] | Tasks paired | Lower / same / higher | Cost per solve ratio [95%] | Reading | MDD 80% |
|---|---|---|---|---|---|---|
| Fable 5.2 minus Fable 5.1 | +8.0 [-5.0, +21.0] | 50 | 8 / 29 / 13 | 0.89x [0.65x, 1.21x] | no measurable difference | +18.1 |
| Fable 5.2 minus Opus 5.5 | -11.0 [-19.0, -4.0] | 50 | 9 / 40 / 1 | 3.39x [2.63x, 4.29x] | lower | +11.5 |
| Fable 5.1 minus Opus 5.5 (descriptive) | -19.0 [-30.0, -8.0] | 50 | 16 / 31 / 3 | 3.79x [3.10x, 4.68x] | lower | +15.4 |

- Fable 5.2 lower than Fable 5.1 on: adaptive-rejection-sampler, cobol-modernization, dna-insert, overfull-hbox, pytorch-model-cli, query-optimize, torch-pipeline-parallelism, video-processing. Higher on: caffe-cifar-10, chess-best-move, compile-compcert, extract-moves-from-video, install-windows-3.11, mteb-retrieve, raman-fitting, sanitize-git-repo, schemelike-metacircular-eval, torch-tensor-parallelism, train-fasttext, winning-avg-corewars, write-compressor.
- Fable 5.2 lower than Opus 5.5 on: adaptive-rejection-sampler, cobol-modernization, configure-git-webserver, filter-js-from-html, overfull-hbox, pytorch-model-cli, query-optimize, torch-pipeline-parallelism, video-processing. Higher on: mcmc-sampling-stan.
- Fable 5.1 lower than Opus 5.5 on: caffe-cifar-10, chess-best-move, compile-compcert, configure-git-webserver, extract-moves-from-video, filter-js-from-html, install-windows-3.11, mteb-retrieve, pytorch-model-cli, raman-fitting, sanitize-git-repo, schemelike-metacircular-eval, torch-tensor-parallelism, train-fasttext, winning-avg-corewars, write-compressor. Higher on: dna-insert, mcmc-sampling-stan, query-optimize.

- Terminations per arm: Fable 5.2 {"timeout":9,"completed":85,"harness_error":6}; Fable 5.1 {"completed":81,"harness_error":9,"timeout":9,"infra_error":1}; Opus 5.5 {"completed":89,"harness_error":6,"model_error":2,"timeout":3}
