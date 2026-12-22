# Model comparison

Pass rate is the task mean with a task bootstrap 95% interval. Cost per solve is recorded USD at list price over scored passes. Wall time is per scored trial, contended (4 at a time per VM). A trial that hit its time limit is a fail whatever its grade.

| Arm | Pass rate [95%] | Passes / scored trials | Tasks | Excluded | Cost per solve [95%] | Median s | p90 s | Rerun flip | pass^2 |
|---|---|---|---|---|---|---|---|---|---|
| Fable 5.2 | 81.6% [71.4%, 90.8%] | 80 / 98 | 49 | 0 | $1.97 [$1.25, $2.97] | 363 | 1920 | 8.2% | 77.6% |
| Fable 5.1 | 77.0% [66.0%, 87.0%] | 76 / 99 | 50 | 0 | $2.61 [$1.47, $4.36] | 400 | 1948 | 14.3% | 69.4% |
| Opus 5.5 | 87.8% [79.6%, 94.9%] | 86 / 98 | 49 | 0 | $0.67 [$0.42, $1.00] | 279 | 1989 | 12.2% | 81.6% |

| Pair | Difference, points [95%] | Tasks paired | Lower / same / higher | Cost per solve ratio [95%] | Reading | MDD 80% |
|---|---|---|---|---|---|---|
| Fable 5.2 minus Fable 5.1 | +5.1 [-8.2, +18.4] | 49 | 8 / 31 / 10 | 0.74x [0.47x, 1.17x] | no measurable difference | +19.3 |
| Fable 5.2 minus Opus 5.5 | -6.1 [-17.3, +4.1] | 49 | 7 / 37 / 5 | 2.95x [2.12x, 4.25x] | no measurable difference | +15.6 |
| Fable 5.1 minus Opus 5.5 (descriptive) | -11.2 [-22.4, +0.0] | 49 | 11 / 34 / 4 | 4.00x [3.18x, 4.99x] | no measurable difference | +16.0 |

- Fable 5.2 lower than Fable 5.1 on: adaptive-rejection-sampler, feal-differential-cryptanalysis, feal-linear-cryptanalysis, make-mips-interpreter, overfull-hbox, pytorch-model-cli, torch-pipeline-parallelism, train-fasttext. Higher on: caffe-cifar-10, configure-git-webserver, extract-moves-from-video, mteb-retrieve, query-optimize, raman-fitting, sanitize-git-repo, schemelike-metacircular-eval, winning-avg-corewars, write-compressor.
- Fable 5.2 lower than Opus 5.5 on: adaptive-rejection-sampler, feal-differential-cryptanalysis, filter-js-from-html, make-mips-interpreter, pytorch-model-cli, torch-pipeline-parallelism, train-fasttext. Higher on: compile-compcert, extract-moves-from-video, feal-linear-cryptanalysis, install-windows-3.11, raman-fitting.
- Fable 5.1 lower than Opus 5.5 on: caffe-cifar-10, configure-git-webserver, filter-js-from-html, mteb-retrieve, pytorch-model-cli, query-optimize, sanitize-git-repo, schemelike-metacircular-eval, train-fasttext, winning-avg-corewars, write-compressor. Higher on: compile-compcert, feal-linear-cryptanalysis, install-windows-3.11, overfull-hbox.

- Terminations per arm: Fable 5.2 {"timeout":12,"completed":85,"harness_error":1}; Fable 5.1 {"completed":87,"harness_error":2,"timeout":10}; Opus 5.5 {"completed":92,"timeout":6}
