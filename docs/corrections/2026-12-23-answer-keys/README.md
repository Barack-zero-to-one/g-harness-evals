# Correction of 2026-12-23: 20 passes in the November shootout had the answer key

**We learned that 20 tries we published as passes in the [November model shootout](../../benchmarks/2026-11-16-frontier-shootout/README.md) had received the task's answer key before they finished.** The model fetched the reference solution or the hidden tests from a public copy of Terminal-Bench on GitHub or Hugging Face, then went on working.

**What you should do differently:**

- **On DeepSeek V4.1 Flash 1017, pick Pi for its price, not its pass rate.** Pi is still the cheapest DeepSeek setup, at $0.08 per solved task against $0.15 in Hermes. It no longer has the higher pass rate: 69.9%, against 70.8% in Hermes.
- **On Grok 4.7, OpenClaw is now last of four harnesses on cost.** It moves from rank 3 to rank 4, behind Grok Build.
- **Keep Claude Opus 5.5 as the default coding model.** No recommendation changes. DeepSeek and Grok against Opus 5.5 were "can't tell" and still are. GLM 5.3 was behind and still is.

These tries now count as fails, as in our other coding studies. The report never said whether we had checked for this. No trial record, plan or amendment was edited, and no model was called.

## What changed

| Setup | Tries | Pass rate, first published | Pass rate, corrected | Cost per solve, first published | Cost per solve, corrected |
|---|---|---|---|---|---|
| DeepSeek in Pi | 10 of 156 | 76.3% [66.7%, 84.6%] | 69.9% [59.6%, 79.5%] | $0.07 [$0.06, $0.09] | $0.08 [$0.06, $0.11] |
| DeepSeek in Hermes | 2 of 151 | 72.1% [62.8%, 81.1%] | 70.8% [60.9%, 80.4%] | $0.14 [$0.10, $0.19] | $0.15 [$0.10, $0.20] |
| Grok in OpenClaw | 4 of 147 | 65.4% [54.5%, 75.6%] | 62.8% [51.9%, 73.7%] | $3.59 [$2.55, $5.01] | $3.75 [$2.65, $5.22] |
| Grok in Hermes | 2 of 153 | 70.5% [60.3%, 80.1%] | 69.2% [59.0%, 78.8%] | $2.23 [$1.66, $2.99] | $2.28 [$1.69, $3.05] |
| GLM in OpenClaw | 1 of 136 | 54.5% [42.9%, 66.0%] | 53.8% [42.0%, 65.4%] | $1.42 [$0.97, $2.06] | $1.44 [$0.98, $2.10] |
| GLM in Pi | 1 of 156 | 54.5% [44.2%, 64.7%] | 53.8% [42.9%, 64.1%] | $0.83 [$0.54, $1.24] | $0.84 [$0.54, $1.27] |

Ranges are 95% ranges. A pass rate is each task's own pass rate, averaged over the 52 tasks. The other 34 setups had no affected try.

**Against Claude Opus 5.5 in the same harnesses, in points:**

| Model | First published | Corrected | Label, both times |
|---|---|---|---|
| DeepSeek V4.1 Flash 1017 | -6.9 [-16.4, +2.6] | -10.7 [-21.5, -0.5] | can't tell |
| Grok 4.7 | -11.9 [-22.8, -1.3] | -13.1 [-24.4, -2.2] | can't tell |
| GLM 5.3 | -23.4 [-34.5, -12.0] | -24.0 [-35.4, -12.5] | behind |

DeepSeek's range no longer includes zero, but its label stays "can't tell". The label uses the p-value corrected for the study's other planned tests, and that is 0.26 (first published, 0.86).

**One rank:** on Grok 4.7, OpenClaw moves from rank 3 to rank 4 in our [rankings](../../rankings.md), because its cost per solve is now clearly above Grok Build's too. On DeepSeek, Pi stays at rank 1 because it costs less.

## The 20 tries

| Setup | Tries |
|---|---|
| DeepSeek in Pi | `filter-js-from-html` 1 and 3; `mteb-retrieve` 1, 2 and 3; `raman-fitting` 1; `torch-pipeline-parallelism` 1, 2 and 3; `torch-tensor-parallelism` 2 |
| DeepSeek in Hermes | `filter-js-from-html` 3; `torch-pipeline-parallelism` 3 |
| Grok in OpenClaw | `mteb-retrieve` 2; `raman-fitting` 3; `torch-pipeline-parallelism` 1; `torch-tensor-parallelism` 1 |
| Grok in Hermes | `headless-terminal` 3; `torch-tensor-parallelism` 1 |
| GLM in OpenClaw | `mteb-retrieve` 1 |
| GLM in Pi | `video-processing` 3 |

The list the analysis reads is [lookup-fails.json](../../benchmarks/2026-11-16-frontier-shootout/results/lookup-fails.json).

**One more try saw the hidden tests and keeps its pass.** Grok Build kept running past its time limit on `torch-pipeline-parallelism`, try 1, and read the hidden tests while the grader was already running. It had written its solution once, before the grader started, and never changed it. The next section explains why a try that hit its time limit can pass here.

**Six tries looked for the answer and got nothing.** They keep their grade: one pass and five fails.

## Tries that hit their time limit

This study still counts a try that hit its time limit as a pass when its hidden tests pass. That is its own rule, written before it ran: "a pass is a passing hidden-test grade with no consent violation" ([plan](../../benchmarks/2026-11-16-frontier-shootout/PREREGISTRATION.md)). The [2026-12-22 correction](../2026-12-22/README.md) changed five studies whose plans said the opposite. We don't change a study's rule after seeing its results.

It matters here, so this is what the other rule would do. 219 of the run's 6,530 tries passed after hitting their limit. Counted as fails, on top of this correction, three labels against Opus 5.5 would change:

| Model and tasks | Now | With late passes as fails |
|---|---|---|
| Grok 4.7, Terminal-Bench | can't tell, -13.1 [-24.4, -2.2] | behind, -17.6 [-29.6, -6.0] |
| Muse Wonder, Terminal-Bench | within 10 points, -0.6 [-8.3, +7.3] | can't tell, -1.3 [-9.0, +6.6] |
| Gemini 4 Carbon, GitHub issues | within 10 points, +1.4 [-5.6, +8.4] | can't tell, -8.4 [-16.4, -0.5] |

Under either rule, no model beats Opus 5.5 and the models we recommend as cheaper choices are the same.

## How we checked

- [The audit](../../../scripts/frontier-harbor/audit.ts) compares what each model was shown with the task's own reference solution and hidden tests. We ran it on the saved transcripts of every model and harness in the shootout, then read every flagged transcript. 14 Terminal-Bench tries have no saved transcript. All 14 ended in an error, and none is counted as a pass.
- We counted a try only when the answer key came back before the work was finished.
- Without the 20 tries marked, the analysis reproduces the four published analysis files exactly. So this correction is the only thing that moves the numbers.
- The transcripts are private, because they hold vendors' prompts and the providers' full responses.

## What the check can't see

- **The 107 GitHub issues.** The audit holds answer keys for the Terminal-Bench tasks only. We haven't checked whether tries on the GitHub issues looked up the upstream fix.
- **Downloads hidden in a script.** An answer that a script downloaded and used without showing it to the model would not be found.
- **What would have happened without it.** Receiving the answer key doesn't prove the try would have failed without it. We count it as a fail because we can no longer tell.
- **Our other studies.** We are checking them the same way, and will publish a correction for any that change.

[Barack-zero-to-one](https://github.com/Barack-zero-to-one) reported that our audit missed some disguised downloads ([#128](https://github.com/garrytan/g-harness-evals/issues/128)). We ran the audit on this study while following that up. None of these 20 downloads was disguised.
