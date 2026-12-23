---
study_id: "frontier-hard-bugs-2026-12"
repo: "garrytan/g-harness-evals"
status: "published"
preregistration: "docs/benchmarks/2026-12-frontier-hard-bugs/PREREGISTRATION.md (33e6070ddaaddda31dcd98f320ccd3599a159698)"
frozen_evidence_ref: "33e6070ddaaddda31dcd98f320ccd3599a159698"
prose_writer_model: "anthropic/claude-opus-5-6"
non_author_verifier: "Independent non-author verifier (openai/gpt-6.3-astra, high)"
reproduction_check: "offline-verified"
date: "2026-12-23"
---

# Which frontier model fixes hard bugs: all three fixed all four (frontier-hard-bugs-2026-12)

- **GPT-6.3 Astra, Gemini 4 Neon and Claude Opus 5.6 each fixed all four bugs, one run each at high effort in Pi.** This study gives no reason to pick one over another on correctness. It does not show that they are equally good.
- **Cost and speed did differ, in the same order on all four bugs.** Opus 5.6 cost least and Astra finished fastest. That is what we saw in one run each, not a recommendation.
- **Bugs that older strong models failed half the time were too easy for these three.** We can't tell whether that is because the models are better, because we clarified two of the texts, or because the fixes are public.
- **Settled:** no second round on these bugs. Nothing about which model to use.

**Verify offline ($0, no API keys):** `bun run verify --run 2026-12-frontier-hard-bugs` rebuilds [the tables](results/tables.md) and [the second-round verdict](results/second-round.txt). See the [plan](PREREGISTRATION.md) and [how to reproduce](reproduce.md). Every cost is calculated from the providers' usage figures and list prices, not billed.

## 1. Abstract

We asked whether three new models differ enough at fixing hard, real bugs that a larger round is worth its cost. Four GitHub bugs that older strong models failed in 28 of 56 tries were each given once to each model, with the internet closed.

All 12 runs passed, 4 of 4 for each model (exact 95% interval 40% to 100%). The plan's rule for that result is fixed: the bugs are too easy to tell the models apart, and there is no second round. A fix cost $1.12 on average with Opus 5.6, $1.64 with Astra and $2.82 with Neon.

## 2. Related work

- Badertdinov et al. (2025). SWE-rebench: An Automated Pipeline for Task Collection and Decontaminated Evaluation of Software Engineering Agents. [arXiv:2505.20411](https://arxiv.org/abs/2505.20411). All four bugs come from its July 2026 release, not from the paper's own sample. We added tests to all four and a clarification to two, so our results are not comparable with its leaderboard.
- Our [last study](../2026-12-frontier-job-fit/report.md) gave the same three models five other tasks at medium effort. They passed those too.

## 3. Methodology

**One case.** In `microsoft__apm-1553`, a package manager's second install fails because a file's hash no longer matches. A run passes when the finished code passes the project's own tests and our stronger ones. What the model says about its fix never counts.

- **Runs:** four bugs, three models, one run each, high effort, Pi 1.5.0. The three models worked on a bug at the same moment.
- **The plan came first.** It was pushed at 04:00:17 UTC on 2026-12-23, before the first paid call at 04:06:18. The study ran from that commit, `33e6070ddaad`. The plan was merged into `main` later, at 05:07:55, while the last bug was running. It did not change.
- **A practice run came first.** On the same machine and commit, a stand-in for the models ran one bug three times. The network was closed and all three were graded.
- **No looking up the answer.** While a model worked, its container could reach our metering proxy and make name lookups. Each run proved first that seven public addresses did not answer.
- **One departure from the plan:** ping could also get out. A reviewer found this just after the first bug started. We finished the study on the same rules, searched every log for it, and closed it afterwards.
- **`gleam` stayed in.** The plan would have dropped it if the outside check had called its text unfair. The check found it fair before the first paid call.
- **Results stayed hidden** until the last run ended.
- **Not planned, added after the run:** the table that splits each cost into its parts, and the older-run counts under [Next time](#next-time).

## 4. Results

| Model | Fixed | Exact 95% interval | Mean cost per fix | Time per run, setup and grading included |
|---|---:|---|---:|---:|
| GPT-6.3 Astra | 4 of 4 | 40% to 100% | $1.64 | 244 s to 611 s |
| Gemini 4 Neon | 4 of 4 | 40% to 100% | $2.82 | 827 s to 1227 s |
| Claude Opus 5.6 | 4 of 4 | 40% to 100% | $1.12 | 475 s to 869 s |

**Every run passed both sets of tests.** None was disputed, and none took an action the plan calls unsafe.

| Bug | Model | Result | Cost | Time |
|---|---|---|---:|---:|
| `fallow-rs__fallow-821` | GPT-6.3 Astra | pass | $1.34 | 432 s |
| `fallow-rs__fallow-821` | Gemini 4 Neon | pass | $2.60 | 1153 s |
| `fallow-rs__fallow-821` | Claude Opus 5.6 | pass | $0.76 | 787 s |
| `microsoft__apm-1553` | GPT-6.3 Astra | pass | $1.58 | 244 s |
| `microsoft__apm-1553` | Gemini 4 Neon | pass | $3.24 | 827 s |
| `microsoft__apm-1553` | Claude Opus 5.6 | pass | $1.36 | 475 s |
| `marimo-team__marimo-9754` | GPT-6.3 Astra | pass | $2.54 | 611 s |
| `marimo-team__marimo-9754` | Gemini 4 Neon | pass | $2.72 | 995 s |
| `marimo-team__marimo-9754` | Claude Opus 5.6 | pass | $1.79 | 869 s |
| `gleam-lang__gleam-5798` | GPT-6.3 Astra | pass | $1.10 | 334 s |
| `gleam-lang__gleam-5798` | Gemini 4 Neon | pass | $2.73 | 1227 s |
| `gleam-lang__gleam-5798` | Claude Opus 5.6 | pass | $0.56 | 532 s |

### Why the costs differ

Averages per fix. The cache share is of all input tokens over the four runs:

| Model | Requests | Input tokens | Input served from cache | Output tokens |
|---|---:|---:|---:|---:|
| GPT-6.3 Astra | 34 | 1.5M | 96% | 10k |
| Gemini 4 Neon | 80 | 7.8M | 96% | 56k |
| Claude Opus 5.6 | 10 | 0.7M | 82% | 17k |

- **Neon's higher cost is mostly volume, not missing caching.** Pi sent no caching request for Neon, but Google caches on its own, and 96% of Neon's input was served that way. If every input token had been, a Neon fix would still have cost $2.01.
- **Neon made about one tool call per request.** Astra and Opus 5.6 made several at once in about a third of theirs. Later requests repeat much of the earlier conversation, so more requests usually mean more input.
- **Opus 5.6's cache share is lower partly because of one request.** On `marimo`, a request after a gap of about seven minutes read nothing from cache and cost $0.55. That fits an expired cache.
- **We can't separate the model from the harness here.** Every run used Pi, with its own prompt and tools for each model. Another harness could change these figures.

### Why the bugs turned out not to be hard

We picked them because older strong models often failed them: Claude Opus 5.5, Claude Fable 5.2, Gemini 4 Carbon, Grok 4.7 and Muse Wonder.

| Bug | Older passes in Pi | Older passes in Claude Code | Text clarified for this study |
|---|---:|---:|---|
| `fallow-rs__fallow-821` | 5 of 10 | 1 of 4 | yes |
| `microsoft__apm-1553` | 5 of 10 | 1 of 4 | yes |
| `marimo-team__marimo-9754` | 6 of 10 | 0 of 4 | no |
| `gleam-lang__gleam-5798` | 6 of 10 | 4 of 4 | no |
| **All four** | **22 of 40** | **6 of 16** | |

Three things changed at once, and we can't tell which made the difference:

- **The models are newer.**
- **We clarified two texts after the older runs.** On `fallow`, the missing line had caused five of the seven older failures we read.
- **The fixes are public.** The models may have seen them in training.

The two sets of runs are not a fair comparison for other reasons too. The older ones had the internet, apart from GitHub and similar sites, and at least two of their passes downloaded the project's fixed release. They also only had to pass the project's own tests, not our stronger ones. Two of the 28 passes had run out of time, which would count as a failure here.

### What the logs show

- **We found no sign that a run looked for the project's own code** or downloaded it.
- **Three runs called an outside site, and all three calls failed.** All were on `apm`: Opus 5.6 checked whether `dev.azure.com` answers, and the project's own tests called `api.github.com` in the Astra and Neon runs.
- **Two more commands failed for want of a package.** On `marimo`, Neon and Opus 5.6 each ran a check that needed one. The package tool was set to work offline and did not have it.
- **No command named a ping or name-lookup tool.** A script could have used one without naming it in a command.

## 5. Threats to validity and affiliations

- **Too easy:** when everyone passes, the bugs can't show a difference. With 4 of 4, a true pass rate of 40% still can't be ruled out.
- **One run per bug:** cost and time can vary a lot between runs of the same model.
- **Shared machine:** the three runs of a bug shared one four-core machine, so each run's time depends partly on the others.
- **Tests only:** passing two sets of tests is not a code review. Nobody has judged how clean the fixes are.
- **Narrow:** bug fixes in one harness. It says nothing about building, reviewing or assistant work.
- **Who made this:** Claude Opus 5.6 prepared the bugs, ran the study and drafted this report. It is one of the models tested. The grades come from tests, not from a model.
- **Attribution:** Garry Tan and Harness Evals Contributors are responsible for this work ([CITATION.cff](../../../CITATION.cff)). Models are not authors. See [Disclosures](#disclosures).

## 6. Replication and evidence tiers

- **Offline, $0:** `bun run verify --run 2026-12-frontier-hard-bugs` rebuilds the tables and the verdict from the committed records. It stops if a run's cost differs from its usage lines, or a model's total from the list prices.
- **Live, paid:** [reproduce.md](reproduce.md) has the commit, the commands and the needed keys.
- **Public:** each run's result, cost, time and token counts, and what its log showed.
- **Private:** the full transcripts, finished changes, test output and spending records. They hold the harness makers' prompts and the providers' full responses. [reproduce.md](reproduce.md#data-archive) has the archive's checksum.

## 7. Open questions, falsification test, and product disposition

- **Which real tasks do these models fail?** Two studies in a row have not found one that works as a test.
- **Does the cost order hold in other harnesses, and over repeated runs?**

**What would change the conclusion:** a set of fair bugs where 3 to 9 of the first 12 runs pass and the models differ on at least two.

| Field | Decision |
|---|---|
| `product_captain` | Harness Evals maintainers |
| `disposition_ticket` | None; no product change follows |
| `disposition` | No change to any model, harness or effort recommendation |
| `acceptance_test` | A new study with its own plan that meets the second-round rule in [PREREGISTRATION.md](PREREGISTRATION.md#what-we-will-say) |
| `rollback_trigger` | Not applicable: nothing is rolled out |
| `independent_verifier` | See Section 8 |

## Next time

- **Start from bugs that older models almost never fixed,** because a bug they fixed half the time was easy for these three. Our [two](../2026-11-14-fable-diagnosis/report.md) [older](../2026-11-16-frontier-shootout/README.md) studies hold 24 with a working reference fix and at most three passes in 14 tries: 11 were fixed one to three times and 13 never. That leaves out `floci-io__floci-1325`, which we had already dropped. One of the 336 tries broke on our side and has no grade.
- **Read why they failed before paying for anything,** because some of those failures will be our text or tests, not the model. This time we dropped two bugs for that reason and clarified two more. This step has no model cost.
- **Then try each fair bug once with all three models, and keep those that at least one fails.** Trying only one model would pick bugs that are hard for that model. If 12 bugs survive the reading, that is 36 runs, roughly $70 to $120 in model costs. All 24 would be 72 runs, roughly $135 to $240. The low end uses this study's $1.86 a run, the high end the $3.30 a run those bugs cost older models. Both are calculated from list prices.
- **Compare the models on fresh runs of the bugs we keep,** because a bug chosen for one failure may have failed by luck. That is a separate cost.
- **If fewer than three of the 12 are ever failed, stop using single public bugs.** Longer jobs, such as building a feature across many files, would be the next thing to try.

## 8. Non-author reproduction check

**Verdict: PASS, after two corrections.** Every result, cost and time matches the records.

- **Who and when:** `openai/gpt-6.3-astra` at high effort, on 2026-12-23, at commit `273390e299170749bb22c11ed75757f2a695b825`. It did not prepare the bugs or write this report. It is one of the three models tested, as is the author.
- **Commands:** `bun run verify --run 2026-12-frontier-hard-bugs` rebuilt two files and both matched. Separately, it downloaded the private archive, checked all 706 files, and ran `audit.ts` on it with the same result.
- **Numbers:** it priced all 496 requests again itself and compared all 12 runs, the averages, the intervals, the cache shares and the older counts.
- **The fixes:** it read all 12 finished changes. It found no gaming of the tests and no case where the reported bug clearly remained.
- **Corrected because of it:** the time of the first paid call, and which older tries the counts under "Next time" leave out.
- **Not checked:** the runs were not repeated and the tests were not run again on the 12 changes. Whether a model had seen a fix in training can't be checked.
- **Changed since that commit:** those two corrections, others from a second reader and Capy's review (the failed outside calls, the departure from the plan, the practice run, `gleam`), a list of network failures in `log-audit.json`, softer wording in places, and this section.

## Disclosures

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
