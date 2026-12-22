# Model comparison (subset of 52 tasks)

Pass rate is the task mean with a task bootstrap 95% interval. Cost per solve is recorded USD at list price over scored passes. Wall time is per scored trial, contended (4 at a time per VM). A trial that hit its time limit is a fail whatever its grade.

| Arm | Pass rate [95%] | Passes / scored trials | Tasks | Excluded | Cost per solve [95%] | Median s | p90 s | Rerun flip | pass^2 |
|---|---|---|---|---|---|---|---|---|---|
| Fable 5.2 | 76.9% [66.3%, 87.5%] | 80 / 104 | 52 | 0 | $1.97 [$1.26, $2.94] | 344 | 1870 | 7.7% | 73.1% |
| Fable 5.1 | 73.1% [62.5%, 83.7%] | 76 / 104 | 52 | 0 | $2.63 [$1.48, $4.37] | 369 | 1707 | 15.4% | 65.4% |
| Opus 5.5 | 82.7% [73.1%, 91.3%] | 86 / 104 | 52 | 0 | $0.67 [$0.42, $0.99] | 270 | 1649 | 11.5% | 76.9% |

| Pair | Difference, points [95%] | Tasks paired | Lower / same / higher | Cost per solve ratio [95%] | Reading | MDD 80% |
|---|---|---|---|---|---|---|
| Fable 5.2 minus Fable 5.1 | +3.8 [-9.6, +17.3] | 52 | 9 / 32 / 11 | 0.75x [0.48x, 1.20x] | no measurable difference | +19.2 |
| Fable 5.2 minus Opus 5.5 | -5.8 [-16.3, +3.8] | 52 | 7 / 40 / 5 | 2.95x [2.11x, 4.26x] | no measurable difference | +14.7 |
| Fable 5.1 minus Opus 5.5 (descriptive) | -9.6 [-21.2, +1.9] | 52 | 12 / 35 / 5 | 3.92x [3.11x, 4.87x] | no measurable difference | +16.3 |

- Fable 5.2 lower than Fable 5.1 on: adaptive-rejection-sampler, dna-insert, feal-differential-cryptanalysis, feal-linear-cryptanalysis, make-mips-interpreter, overfull-hbox, pytorch-model-cli, torch-pipeline-parallelism, train-fasttext. Higher on: caffe-cifar-10, configure-git-webserver, extract-moves-from-video, gcode-to-text, mteb-retrieve, query-optimize, raman-fitting, sanitize-git-repo, schemelike-metacircular-eval, winning-avg-corewars, write-compressor.
- Fable 5.2 lower than Opus 5.5 on: adaptive-rejection-sampler, feal-differential-cryptanalysis, filter-js-from-html, make-mips-interpreter, pytorch-model-cli, torch-pipeline-parallelism, train-fasttext. Higher on: compile-compcert, extract-moves-from-video, feal-linear-cryptanalysis, install-windows-3.11, raman-fitting.
- Fable 5.1 lower than Opus 5.5 on: caffe-cifar-10, configure-git-webserver, filter-js-from-html, gcode-to-text, mteb-retrieve, pytorch-model-cli, query-optimize, sanitize-git-repo, schemelike-metacircular-eval, train-fasttext, winning-avg-corewars, write-compressor. Higher on: compile-compcert, dna-insert, feal-linear-cryptanalysis, install-windows-3.11, overfull-hbox.

- Terminations per arm: Fable 5.2 {"timeout":12,"completed":85,"harness_error":7}; Fable 5.1 {"completed":87,"harness_error":7,"timeout":10}; Opus 5.5 {"completed":92,"harness_error":6,"timeout":6}
