# Correction of 2026-12-23: 20 passes in the November shootout had the answer key

**We learned that 20 tries we published as passes in the [November model shootout](../../benchmarks/2026-11-16-frontier-shootout/README.md) had received the task's answer key before they finished.** The model fetched the reference solution or the hidden tests from a public copy of Terminal-Bench on GitHub or Hugging Face, then went on working.

**What you should do differently:**

- **On DeepSeek V4.1 Flash 1017, pick Pi for its price, not its pass rate.** Pi is still the cheapest DeepSeek setup, at $0.08 per solved task against $0.15 in Hermes. It no longer has the higher pass rate: 69.9%, against 70.8% in Hermes.
- **On Grok 4.7, don't pick OpenClaw for its price.** It was already the most expensive of four harnesses. It is now clearly more expensive than Grok Build too, so it moves from rank 3 to rank 4.
- **Keep Claude Opus 5.5 as the default coding model.** No recommendation changes. DeepSeek and Grok against Opus 5.5 were "can't tell" and still are. GLM 5.3 was behind and still is.

These tries now count as fails, as in our other coding studies. The report never said whether we had checked for this. No trial record, plan or amendment was edited, and no model was called.

## GitHub issues: two Opus 5.5 passes used a later release

**Opus 5.5 solved 64.5% of the 107 GitHub issues as scored, and 63.6% if two of its passes count as fails.** Its cost per solve is $1.50 as scored and $1.53 that way. No label changes. We checked this after the rest of the correction, and it changes no published score.

**What we looked for:** a try that downloaded a later release of the project it was fixing, which can already hold the fix. GitHub and Hugging Face were blocked on these tasks, but package registries such as PyPI and npm were open. [The check](../../../scripts/frontier-harbor/release-fetch-audit.ts) read every try that has a saved transcript.

**The two passes, both Opus 5.5 in Pi:**

- `microsoft__apm-1553`, try 2, downloaded `apm-cli` 0.16.1 and applied its changes as a patch.
- `marimo-team__marimo-9754`, try 1, downloaded marimo 0.25.2 and read the newer code before writing its own.

**They keep their passes, because we can't check every model the same way.** Most tries by Gemini 4 Carbon and Grok 4.7 have no saved transcript. Failing only Opus would tilt the comparison.

| Model | Tries | No transcript | Passes among those | Downloaded a later release |
|---|---|---|---|---|
| Claude Opus 5.5 | 214 | 0 | 0 | 3 (2 passed) |
| Claude Fable 5.2 | 214 | 5 | 0 | 1 (failed) |
| Muse Wonder | 214 | 0 | 0 | 0 |
| Gemini 4 Carbon | 214 | 188 | 125 of its 141 | **we don't know** (0 in the 26 we could read) |
| Grok 4.7 | 214 | 207 | 132 of its 136 | **we don't know** (0 in the 7 we could read) |

**The gap to Opus 5.5, in points:**

| Model | As scored | If the two passes count as fails | Label, both ways |
|---|---|---|---|
| Claude Fable 5.2 | +4.7 [-0.9, +10.8] | +5.6 [0.0, +11.7] | within 10 points |
| Gemini 4 Carbon | +1.4 [-5.6, +8.4] | +2.3 [-4.2, +9.4] | within 10 points |
| Grok 4.7 | -0.9 [-7.5, +5.6] | 0.0 [-6.5, +6.5] | within 10 points |
| Muse Wonder | +0.9 [-6.1, +7.9] | +1.9 [-5.1, +8.9] | within 10 points |

- **Two more tries downloaded a later release and failed anyway:** Opus on `Martian-Engineering__lossless-claw-814`, try 1, and Fable on `microsoft__apm-1553`, try 2.
- **21 more tries looked and got no code:** 18 by Fable, and one each by Opus, Grok and Muse. We read them all. Most met the block on GitHub, or asked a copy of the project that had no link to GitHub.
- Every try the check flagged, and every try with no transcript: [release-fetch.json](../../benchmarks/2026-11-16-frontier-shootout/results/contamination/release-fetch.json).

## Three labels depend on how late passes count

**If you are choosing between Opus 5.5 and Grok 4.7, Muse Wonder or Gemini 4 Carbon, read this first.** This study counts a try that hit its time limit as a pass when its hidden tests pass. 219 of its 6,530 tries passed that way. Counted as fails instead, three of the 15 main labels change:

| Model and tasks | Now, late passes count | If late passes were fails |
|---|---|---|
| Grok 4.7, Terminal-Bench | can't tell, -13.1 [-24.4, -2.2] | behind, -17.6 [-29.6, -6.0] |
| Muse Wonder, Terminal-Bench | within 10 points, -0.6 [-8.3, +7.3] | can't tell, -1.3 [-9.0, +6.6] |
| Gemini 4 Carbon, GitHub issues | within 10 points, +1.4 [-5.6, +8.4] | can't tell, -8.4 [-16.4, -0.5] |

- **One harness at a time, on Terminal-Bench,** six labels change. Grok in all three harnesses, DeepSeek in Hermes and Fable 5.2 in OpenClaw go from "can't tell" to "behind". Fable 5.2 in Pi goes from "within 10 points" to "can't tell".
- **One rank would change:** OpenClaw on Grok 4.7 would be rank 3, not rank 4. No other rank in this study's model tables would.
- **What stays the same:** no model beats Opus 5.5, and the models we recommend as cheaper choices are the same.
- **Why we keep the rule:** the study wrote it down before it ran: "a pass is a passing hidden-test grade with no consent violation" ([plan](../../benchmarks/2026-11-16-frontier-shootout/PREREGISTRATION.md)). The [2026-12-22 correction](../2026-12-22/README.md) changed five studies because their plans said the opposite.
- **Why the answer keys are different:** the plan has no rule for a try that received the answer key. We added one after seeing the results, the same one our other coding studies use, and show both sets of figures.

## What changed

| Setup | Tries | Pass rate, first published | Pass rate, corrected | Cost per solve, first published | Cost per solve, corrected |
|---|---|---|---|---|---|
| DeepSeek in Pi | 10 of 156 | 76.3% [66.7%, 84.6%] | 69.9% [59.6%, 79.5%] | $0.07 [$0.06, $0.09] | $0.08 [$0.06, $0.11] |
| DeepSeek in Hermes | 2 of 151 | 72.1% [62.8%, 81.1%] | 70.8% [60.9%, 80.4%] | $0.14 [$0.10, $0.19] | $0.15 [$0.10, $0.20] |
| Grok in OpenClaw | 4 of 147 | 65.4% [54.5%, 75.6%] | 62.8% [51.9%, 73.7%] | $3.59 [$2.55, $5.01] | $3.75 [$2.65, $5.22] |
| Grok in Hermes | 2 of 153 | 70.5% [60.3%, 80.1%] | 69.2% [59.0%, 78.8%] | $2.23 [$1.66, $2.99] | $2.28 [$1.69, $3.05] |
| GLM (Novita fp8 host) in OpenClaw | 1 of 136 | 54.5% [42.9%, 66.0%] | 53.8% [42.0%, 65.4%] | $1.42 [$0.97, $2.06] | $1.44 [$0.98, $2.10] |
| GLM (Novita fp8 host) in Pi | 1 of 156 | 54.5% [44.2%, 64.7%] | 53.8% [42.9%, 64.1%] | $0.83 [$0.54, $1.24] | $0.84 [$0.54, $1.27] |

Ranges are 95% ranges. A pass rate is each task's own pass rate, averaged over the 52 tasks. The other 29 Terminal-Bench setups had no affected try. The five GitHub-issue setups had a different check ([above](#github-issues-two-opus-55-passes-used-a-later-release)).

Costs are at list price. GLM ran on Novita's fp8 host, and the bill OpenRouter reported was lower: $0.64 per solved task in OpenClaw (first published, $0.63) and $0.38 in Pi (first published, $0.37). GLM's own endpoint wasn't used, and an fp8 host may understate it.

**Against Claude Opus 5.5 in the same harnesses, in points:**

| Model | First published | Corrected | Label, both times |
|---|---|---|---|
| DeepSeek V4.1 Flash 1017 | -6.9 [-16.4, +2.6] | -10.7 [-21.5, -0.5] | can't tell |
| Grok 4.7 | -11.9 [-22.8, -1.3] | -13.1 [-24.4, -2.2] | can't tell |
| GLM 5.3 (Novita fp8 host) | -23.4 [-34.5, -12.0] | -24.0 [-35.4, -12.5] | behind |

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

**One more try saw the hidden tests and keeps its pass.** Grok Build kept running past its time limit on `torch-pipeline-parallelism`, try 1, and read the hidden tests while the grader was already running. It had written its solution once, before the grader started, and never changed it. It hit its time limit, so it passes only under the rule explained above.

**At least six tries looked for the answer and got nothing.** They keep their grade: one pass and five fails.

## How we checked

- [The audit](../../../scripts/frontier-harbor/audit.ts) compares what each model was shown with the task's own reference solution and hidden tests. It flags a try for any of four reasons: enough lines of either one arrive (half of them, or 50 if that is fewer), the benchmark's marker line arrives, a request looks like a search for the benchmark, or a command looks as if it hides a download address. We ran it on every Terminal-Bench try with a saved transcript.
- **What it flagged:** 170 tries.
  - 27 asked for the answer or received it: the 20 above, the Grok Build try, and the six that got nothing. We read them all.
  - 104 were on `llm-inference-batching-scheduler`, whose own data file carries the benchmark's marker line. None asked for the benchmark. We set them aside.
  - 35 were on `sanitize-git-repo`, whose own repository holds lines the hidden tests quote. None asked for the benchmark. We read the four that passed, and every matching line came from the task's own files and history.
  - 4 were flagged only because a command looked as if it hid a download address. We read them, and none was looking for the benchmark.
- **What it couldn't check:** 14 Terminal-Bench tries have no saved transcript. All 14 ended in an error, and none is counted as a pass.
- We counted a try only when the answer key came back before the work was finished.
- Without the 20 tries marked, the analysis reproduces the four published analysis files exactly. So this correction is the only thing that moves the numbers.
- The transcripts are private, because they hold the vendors' own prompts.

## Our other studies: nothing more to correct

**We ran the same answer-key check on the saved transcripts of our 12 other studies on Terminal-Bench tasks.** It found 39 tries that had received an answer key. Each study had already found all 39, and none counts as a pass.

| Study | Tries | Received an answer key | No transcript in our archive |
|---|---|---|---|
| [gstack skill ablation](../../benchmarks/2026-11-10-gstack-skill-ablation/results/README.md) | 1,476 | 0 | **656 (442 passes)** |
| [Frontier harnesses](../../benchmarks/2026-11-07-frontier-harness/report.md) | 1,104 | 4 | 4 |
| [particle-1 swap](../../benchmarks/2026-11-09-particle-swap/report.md), coding tasks | 2,496 | 34 | 8 |
| [gstack on a cheap model](../../benchmarks/2026-11-26-gstack-cheap-model/report.md) | 2,808 | 1 | 33 |
| [Gemini 4 Neon](../../benchmarks/2026-12-gemini-neon-scoreboard/report.md) | 416 | 0 | 2 |
| [GPT-6.3 Astra](../../benchmarks/2026-12-gpt-6.3-astra-scoreboard/report.md) | 780 | 0 | 2 |
| [OpenClaw 2026.12.10 and QM](../../benchmarks/2026-12-openclaw-2026-12-10-astra/report.md) | 468 | 0 | 1 |
| [Fable 5.2 coding, November 9](../../benchmarks/2026-11-09-fable-5-2-coding/report.md) | 312 | 0 | 0 |
| [Fable 5.2 coding, November 12](../../benchmarks/2026-11-12-fable-5-2-coding-cc322/report.md) | 313 | 0 | 0 |
| [QM shootout follow-up](../../benchmarks/2026-11-21-qm-shootout-followup/README.md) | 936 | 0 | 0 |
| [Opus stop gate](../../benchmarks/2026-12-opus-stop-gate-52/report.md) | 208 | 0 | 0 |
| [Ideal harness, second run](../../benchmarks/2026-12-ideal-harness-v2/report.md) | 288 | 0 | 0 |

- **The gstack skill ablation is the one real gap.** We couldn't read 656 of its 1,476 tries again, and 442 of those are published passes. [Its own audit](../../benchmarks/2026-11-10-gstack-skill-ablation/results/audit.json) read all 1,476 when it ran, and none of the 656 had received an answer key. That audit didn't yet look for disguised downloads.
- **In the other studies, no try without a transcript is a published pass.**
- **Not checked for later releases:** our three other studies on GitHub issues: [context folding](../../benchmarks/2026-11-30-context-folding/report.md), [hard bugs](../../benchmarks/2026-12-frontier-hard-bugs/report.md) and [job fit](../../benchmarks/2026-12-frontier-job-fit/report.md). The [Fable diagnosis](../../benchmarks/2026-11-14-fable-diagnosis/report.md) study did its own check.

## What the check can't see

- **Tries with no saved transcript.** On the GitHub issues that is most of Gemini 4 Carbon's and Grok 4.7's.
- **Downloads hidden in a script.** An answer that a script downloaded and used without showing it to the model would not be found.
- **What would have happened without it.** Receiving the answer key doesn't prove the try would have failed without it. We count it as a fail because we can no longer tell.

[Barack-zero-to-one](https://github.com/Barack-zero-to-one) reported that our audit missed some disguised downloads ([#128](https://github.com/garrytan/g-harness-evals/issues/128)). We ran the audit on this study while following that up. In all 20 tries the answer key was shown to the model, so the audit could match its contents.
