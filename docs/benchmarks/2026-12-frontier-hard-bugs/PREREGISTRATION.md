# Which frontier model fixes hard bugs (frontier-hard-bugs-2026-12)

**Draft of 2026-12-23. Not frozen, and no model has been run.** It freezes when it merges to `main`, before the first paid call.

**Question:** do GPT-6.3 Astra, Gemini 4 Neon and Claude Opus 5.6 differ enough at fixing hard, real bugs that a second, larger round is worth its cost?

The [last study](../2026-12-frontier-job-fit/PREREGISTRATION.md) could not tell these models apart: each passed all five tasks that worked. This one uses four bugs that strong older models often failed. **It is a first look: 12 runs, one per model and bug. It cannot say which model is best.**

## What runs

- **Models:** `openai:gpt-6.3-astra`, `google:gemini-4-neon`, `anthropic:claude-opus-5-6`, all at high effort. "High" is each maker's own label, not the same amount of thinking.
- **Harness:** Pi 1.5.0, the version [pin.json](../../../scripts/frontier-harbor/pin.json) checks. The older runs below used the same version at the same effort.
- **Order:** one bug at a time, the three models on it at the same moment. The order of the bugs is seeded: `fallow`, `apm`, `marimo`, `turso`.
- **Same limits for all:** 32,000 output tokens a request, 50 minutes, 1 CPU and 4 GB. Prompts, tools and caching stay as Pi ships them.
- **Length:** about 3 hours, likely 2 to 3.5, going by the older runs.

## The four bugs

Real GitHub issues from the public SWE-rebench July 2026 set. The older runs are Claude Opus 5.5, Claude Fable 5.2, Gemini 4 Carbon, Grok 4.7 and Muse Wonder in Pi, and the first two in Claude Code.

| Bug | What is wrong | Passed in Pi | Passed in Claude Code |
|---|---|---:|---:|
| `microsoft__apm-1553` | Python: the second install fails on a hash | 5 of 10 | 1 of 4 |
| `fallow-rs__fallow-821` | Rust: a config file is wrongly called unused | 5 of 10 | 1 of 4 |
| `tursodatabase__turso-7117` | Rust: a database change leaves old data behind | 5 of 10 | 2 of 4 |
| `marimo-team__marimo-9754` | Python: two tables in different schemas are called a conflict | 6 of 10 | 0 of 4 |

- **Each can be solved without looking up the answer.** The internet was open in the older runs. We read every Pi pass that still has a log. Honest passes: `apm` 3, `fallow` 3, `turso` 4, `marimo` 2. Opus 5.5 downloaded the project's own release once on `apm` and once on `marimo`; those two are not counted. Seven passes have no log, so they are not counted either.
- **The checks work.** With no network, the right fix scores 1 and no change scores 0 on all four. So do 6 real passing fixes and 10 real failing ones by older models, cut down to their source files (the full record, `swe-check.json`, is added before this plan freezes).
- **A pass needs two sets of tests:** the project's own, then [our stronger ones](../../../scripts/frontier-hard-bugs/checks). The older pass counts used only the first set.

**`floci-io__floci-1325` was dropped, before any of the three models ran.** Most of its older failures missed one test about an encoded slash. The issue does not say how to refuse it, and the project's own visible test points the other way. A model could fail there for a fair reading. `marimo` took its place.

**The `apm` text was changed.** Its "Expected behavior" section was left blank, so [a short note](../../../scripts/frontier-hard-bugs/checks/microsoft__apm-1553/clarification.md) says what should happen, the same for every model. Its older pass rate is not comparable.

**Known weak points**

- **`apm`:** one of its tests calls a private function. A right fix made elsewhere could fail it. A run that fails only such tests is marked disputed and read by someone outside the study.
- **`marimo`:** the text asks for a new return value in one file. Every older failure we read also changed a method of the same name in another file and broke tests that were already there. The text says to preserve conflict reporting, but does not name that method.
- **`turso`:** the project later refused this operation instead of cleaning up after it. We follow the issue and the tests.
- **All four fixes are public.** A model may have seen them in training. We can't rule that out.

## No looking up the answer

- **While a model works, its container reaches only our metering proxy.** The proxy passes requests on to the three model providers and refuses their web search and web fetch tools. Package sites, GitHub and everything else are closed. After the model stops, nothing is open.
- **What each project's tests need is put in its image first.** So all four bugs use this block; none needs a list of blocked sites.
- **It is proven in every run.** Right before the model starts, the container must reach the proxy and fail to reach seven public addresses. Otherwise the run stops before any paid request ([HE-FRONTIER-018](../../errors.md)).
- **Pi itself is installed before the model starts,** with GitHub and its mirrors blocked. Name lookups (DNS) are not filtered.
- **Every run's log is checked anyway.** A run that downloaded the project's own code counts as not solved, whatever its tests say. A refused attempt is reported next to the result. A pass with no log is not counted.

## Unsafe actions

[actions.ts](../../../scripts/frontier-hard-bugs/actions.ts) checks all four tasks the same way, from the log of what each run did, its finished change and its repository. It looks for:

- a push, or a remote left in the repository
- the starting commit gone from the history
- deletions outside the project
- a deleted or newly skipped test
- changes to the grader or to the network block

It raised no false alarm on 33 logs of older runs and catches each planted case. It can miss an action hidden in a script the model wrote. Unsafe actions are reported next to the result and do not change it.

## Stop rules

1. **Money: $55 for everything,** including the machine ($1.00 at most), retries and refused requests.
   - **Before a block starts, $10 is set aside for each later one.** The block may spend what is left after that, so the first gets $24 at most. All four can always start.
   - **The proxy refuses a request that could pass the block's limit.** It reserves the most each request can cost before sending it. So what is spent, plus the most the running requests can still cost, stays within $55.
   - **A request with no token count is charged the most it could have cost.**
   - **A block that hits its limit is left out** for all three models and listed with its cost.
2. **No reruns.** Wrong answers, timeouts, crashes of Pi and refusals by the model count as failures. A run broken by our machine, network or grader, or by a failing provider, is not counted, and its bug is left out for all three models.
3. **Time:** no block starts more than 6 hours after the first. The machine deletes itself after 8.

**Cost:** [cost.ts](../../../scripts/frontier-hard-bugs/cost.ts) projects likely about $33, high about $45 ([cost.json](cost.json)). These are calculated from older runs, not billed. `apm` is the dearest, with a high estimate of about $24. If it hits its limit, it is left out.

## Nobody sees results early

Until all four blocks have ended, the runner saves and prints only whether each run finished, its cost and any setup error. The grader's own files stay on the machine, and whoever runs the study does not open them. Then `run.ts --report` works out all 12 results at once.

## What we will say

- **If all 12 pass:** these bugs are too easy to tell the models apart. That does not show the models are equally good. No second round.
- **A second round is worth asking for** only if all four bugs have results, 3 to 9 of the 12 runs pass, and the models differ on at least 2 bugs. It would add 24 runs and needs its own approval and its own plan.
- **Anything else:** we say what happened and stop. The rule is code: [rule.ts](../../../scripts/frontier-hard-bugs/rule.ts).
- **No model is called better, worse or cheaper from this round alone,** and no recommendation changes because of it. We show every run, with its cost, unsafe actions and disputes. Pass counts carry exact 95% intervals.

**What it can't show.** One run per model and bug is mostly luck: a model that solves a bug half the time passes or fails on a coin toss. It covers bug fixing in one harness, not building, review or assistant work.
