# Model comparison (subset of 50 tasks)

Pass rate is the task mean with a task bootstrap 95% interval. Cost per solve is recorded USD at list price over scored passes. Wall time is per scored trial, contended (4 at a time per VM). A trial that hit its time limit is a fail whatever its grade.

| Arm | Pass rate [95%] | Passes / scored trials | Tasks | Excluded | Cost per solve [95%] | Median s | p90 s | Rerun flip | pass^2 |
|---|---|---|---|---|---|---|---|---|---|
| Fable 5.2 | 79.0% [68.0%, 89.0%] | 79 / 100 | 50 | 0 | $1.99 [$1.26, $2.96] | 357 | 1920 | 6.0% | 76.0% |
| Fable 5.1 | 72.0% [60.0%, 83.0%] | 72 / 100 | 50 | 0 | $2.74 [$1.54, $4.67] | 400 | 1948 | 16.0% | 64.0% |
| Opus 5.5 | 84.0% [75.0%, 92.0%] | 84 / 100 | 50 | 0 | $0.68 [$0.42, $1.01] | 279 | 1989 | 12.0% | 78.0% |

| Pair | Difference, points [95%] | Tasks paired | Lower / same / higher | Cost per solve ratio [95%] | Reading | MDD 80% |
|---|---|---|---|---|---|---|
| Fable 5.2 minus Fable 5.1 | +7.0 [-6.0, +20.0] | 50 | 7 / 32 / 11 | 0.73x [0.47x, 1.16x] | no measurable difference | +18.8 |
| Fable 5.2 minus Opus 5.5 | -5.0 [-15.0, +5.0] | 50 | 6 / 40 / 4 | 2.92x [2.12x, 4.22x] | no measurable difference | +14.0 |
| Fable 5.1 minus Opus 5.5 (descriptive) | -12.0 [-23.0, -1.0] | 50 | 12 / 34 / 4 | 4.02x [3.18x, 5.03x] | lower | +15.8 |

- Fable 5.2 lower than Fable 5.1 on: adaptive-rejection-sampler, dna-insert, make-mips-interpreter, overfull-hbox, pytorch-model-cli, torch-pipeline-parallelism, train-fasttext. Higher on: caffe-cifar-10, configure-git-webserver, extract-moves-from-video, gcode-to-text, mteb-retrieve, query-optimize, raman-fitting, sanitize-git-repo, schemelike-metacircular-eval, winning-avg-corewars, write-compressor.
- Fable 5.2 lower than Opus 5.5 on: adaptive-rejection-sampler, filter-js-from-html, make-mips-interpreter, pytorch-model-cli, torch-pipeline-parallelism, train-fasttext. Higher on: compile-compcert, extract-moves-from-video, install-windows-3.11, raman-fitting.
- Fable 5.1 lower than Opus 5.5 on: caffe-cifar-10, configure-git-webserver, filter-js-from-html, gcode-to-text, mteb-retrieve, pytorch-model-cli, query-optimize, sanitize-git-repo, schemelike-metacircular-eval, train-fasttext, winning-avg-corewars, write-compressor. Higher on: compile-compcert, dna-insert, install-windows-3.11, overfull-hbox.

- Terminations per arm: Fable 5.2 {"timeout":12,"completed":82,"harness_error":6}; Fable 5.1 {"completed":83,"harness_error":7,"timeout":10}; Opus 5.5 {"completed":88,"harness_error":6,"timeout":6}
