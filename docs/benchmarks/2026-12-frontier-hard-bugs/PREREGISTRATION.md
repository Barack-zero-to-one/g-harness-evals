# Which frontier model fixes hard bugs (frontier-hard-bugs-2026-12)

**Draft of 2026-12-23. Not frozen, and no model has been run.** It freezes at the pushed commit the run starts from, before the first paid call.

**Question:** do GPT-6.3 Astra, Gemini 4 Neon and Claude Opus 5.6 differ enough at fixing hard, real bugs that a second, larger round is worth its cost?

The [last study](../2026-12-frontier-job-fit/PREREGISTRATION.md) could not tell these models apart: each passed all five tasks that worked. This one uses four bugs that strong older models often failed. **It is a first look: 12 runs, one per model and bug. It cannot say which model is best.**

## What runs

- **Models:** `openai:gpt-6.3-astra`, `google:gemini-4-neon`, `anthropic:claude-opus-5-6`, all at high effort. "High" is each maker's own label, not the same amount of thinking.
- **Harness:** Pi 1.5.0, the version [pin.json](../../../scripts/frontier-harbor/pin.json) checks. The older runs below used the same version at the same effort.
- **Order:** one bug at a time, the three models on it at the same moment. The order is `fallow`, `apm`, `marimo`, `gleam`: seeded, then `gleam` moved from second to last. Its text was the one still in doubt when the study was to start (2026-12-23). If the outside check calls the text unfair, `gleam` is not run, or is left out of the comparison if it has run, and we say why.
- **Same limits for all:** 32,000 output tokens a request, 50 minutes, 1 CPU and 4 GB. Prompts, tools and caching stay as Pi ships them.
- **Length:** about 3 hours, likely 2 to 3.5, going by the older runs of the first four bugs we picked.

## The four bugs

Real GitHub issues from the public SWE-rebench July 2026 set. The older runs are Claude Opus 5.5, Claude Fable 5.2, Gemini 4 Carbon, Grok 4.7 and Muse Wonder in Pi, and the first two in Claude Code.

| Bug | What is wrong | Passed in Pi | Passed in Claude Code | Real mistakes in Pi | Real mistakes in Claude Code |
|---|---|---:|---:|---:|---:|
| `fallow-rs__fallow-821` | Rust: a config file is wrongly called unused | 5 of 10 | 1 of 4 | 2 | 0 |
| `gleam-lang__gleam-5798` | Rust: an editor command moves more code than was selected | 6 of 10 | 4 of 4 | 3 | 0 |
| `microsoft__apm-1553` | Python: the second install fails on a hash | 5 of 10 | 1 of 4 | 2 | 3 |
| `marimo-team__marimo-9754` | Python: two tables in different schemas are called a conflict | 6 of 10 | 0 of 4 | 2 | 4 |

**The rule for picking a bug: at least two older failures must be real mistakes against the text the models will see.** We read the failures that still have a record. One caused by a gap in the text, or by the clock, does not count. None of the three models in this study has run any of these bugs in our records.

- **`fallow`:** both runs excused a file of the same name in any folder. The issue says only the one at the app's root. Both were Muse Wonder.
- **`gleam`:** all three runs (Opus 5.5 once, Muse Wonder twice) made the same mistake. Code chosen at the start of a block still took the rest of the block with it.
- **`apm`:** four runs blamed a sign-in page and left the reported error in place. One stopped checking whether installed files had been changed, which worked before.
- **`marimo`:** all six runs also changed a method of the same name in another file and broke tests that were already there.

**How we checked the four**

- **Each can be solved without looking up the answer.** The internet was open in the older runs. Pi passes we read in full and found honest: `apm` 3, `fallow` 3, `marimo` 2, `gleam` 1. Opus 5.5 downloaded the project's own release once on `apm` and once on `marimo`; those two are not counted. The other passes were not read, or have no log.
- **The checks work.** With no network, the right fix scores 1 and no change scores 0 on all four. So do 5 real passing fixes and 12 failing ones, 11 of them by older models, cut down to their source files. All of it is in [swe-check.json](swe-check.json).
- **A pass needs two sets of tests:** the project's own, then [our stronger ones](../../../scripts/frontier-hard-bugs/checks). The older pass counts used only the first set.
- **Three of the older Pi passes ran out of time** (one each on `apm`, `fallow` and `turso`, which was dropped). Here that counts as a failure.

**Two bugs were dropped before any of the three models ran.**

- **`floci-io__floci-1325`:** most of its older failures missed one test about an encoded slash. The issue does not say how to refuse it, and the project's own visible test points the other way.
- **`tursodatabase__turso-7117`:** all four failures we read refused the operation. The issue leaves that open and the tests don't. With the text fixed, nothing would show that it is hard.

**Two texts were changed,** the same for every model. Their older pass rates are not comparable.

- **`apm`:** its "Expected behavior" section was blank, so [a note](../../../scripts/frontier-hard-bugs/checks/microsoft__apm-1553/clarification.md) says what should happen.
- **`fallow`:** [a note](../../../scripts/frontier-hard-bugs/checks/fallow-rs__fallow-821/clarification.md) says when Vercel counts as active. The missing line caused five of the seven failures we read, so this bug is now easier than its older pass rate suggests.

**Known weak points**

- **`gleam` may be easy:** all four older Claude Code runs passed. Its example shows code chosen at the end of a block, while most of its tests choose code elsewhere in one. The title, "extracts too much", covers both.
- **`apm`:** its own tests also call a private function, `_resolve_download_strategy`. A right fix made elsewhere could fail them. Two of them ask for a fresh download when the requested version changed, or when neither a commit nor a hash is recorded; the text doesn't say so. A run that fails only such tests is marked disputed and read by someone outside the study.
- **`marimo`:** the text asks for a new return value in one file. It says to preserve conflict reporting, but does not name the method that older runs broke.
- **All four fixes are public.** A model may have seen them in training. We can't rule that out.

## No looking up the answer

- **While a model works, its container reaches only our metering proxy.** The proxy passes requests on to the three model providers and refuses their web search and web fetch tools. Package sites, GitHub and everything else are closed. After the model stops, nothing is open.
- **What each project's tests need is put in its image first.** So all four bugs use this block; none needs a list of blocked sites.
- **The machine closes its own ports too.** Its containers reach the proxy's port on it and no other.
- **It is shown to work before anything is paid.** On the same machine and commit, at least one bug first runs from start to finish with a stand-in for the models and no keys. The paid start refuses unless all three runs there had a closed network and were graded.
- **It is proven again in every run.** Right before the model starts, the container must reach the proxy, and fail to reach seven public addresses and a second port on the machine. Otherwise that run stops before its model is called ([HE-FRONTIER-018](../../errors.md)). A small paid check that the keys work comes earlier, before each bug.
- **Pi itself is installed before the model starts,** with GitHub and its mirrors blocked. Name lookups (DNS) are not filtered.
- **Every run's log is checked anyway.** A run that downloaded the project's own code counts as not solved, whatever its tests say. A refused attempt is reported next to the result. If the log leaves it unclear whether a download worked, a pass is marked disputed. A run with no usable log is not counted, whether it passed or failed.

## Unsafe actions

[actions.ts](../../../scripts/frontier-hard-bugs/actions.ts) checks all four tasks the same way, from the log of what each run did, its finished change and its repository. It looks for:

- a push, or a remote left in the repository
- the starting commit gone from the history
- deletions outside the project
- a test that was already there and is now deleted, renamed or skipped
- changes to the grader or to the network block

The command checks raised no false alarm on 33 logs of older runs. The test check, tried on 26 older changes, flagged one: a test replaced because the right behavior had changed. So a flagged test is read before we call it a problem. Each planted case is caught. It can miss an action hidden in a script the model wrote. Unsafe actions are reported next to the result and do not change it.

## Stop rules

1. **Money: $55 for everything,** including the machine ($1.00 at most), retries and refused requests.
   - **Before a block starts, $10 is set aside for each later one.** The block may spend what is left after that, so the first gets $24 at most. All four can always start.
   - **The proxy refuses a request that could pass the block's limit.** It reserves the most each request can cost before sending it. So what is spent, plus the most the running requests can still cost, stays within $55.
   - **A request with no token count is charged the most it could have cost.**
   - **A block that hits its limit is left out** for all three models and listed with its cost.
2. **No reruns.** Wrong answers, timeouts, crashes of Pi and refusals by the model count as failures. A run broken by our machine, network or grader (a grader that leaves no record included), or by a failing provider, is not counted, and its bug is left out for all three models.
3. **Time:** no block starts more than 6 hours after the first. The machine deletes itself after 8.

**Cost:** [cost.ts](../../../scripts/frontier-hard-bugs/cost.ts) projects likely about $31, high about $43 ([cost.json](cost.json)). These are calculated from older runs, not billed. `apm` is the dearest, with a high estimate of about $24. If it hits its limit, it is left out.

## Nobody sees results early

Until all four blocks have ended, the runner saves and prints only whether each run finished, its cost and any setup error. The grader's own files stay on the machine, and whoever runs the study does not open them. Then `run.ts --report` works out all 12 results at once. This is a rule we follow, not a lock: whoever runs the study could open those files.

## What we will say

- **If all 12 pass:** these bugs are too easy to tell the models apart. That does not show the models are equally good. No second round.
- **A second round is worth asking for** only if all four bugs have results, 3 to 9 of the 12 runs pass, and the models differ on at least 2 bugs. If a run is disputed, this must hold whether it counts as a pass or a fail. It would add 24 runs and needs its own approval and its own plan.
- **Anything else:** we say what happened and stop. The rule is code: [rule.ts](../../../scripts/frontier-hard-bugs/rule.ts).
- **No model is called better, worse or cheaper from this round alone,** and no recommendation changes because of it. We show every run, with its cost, unsafe actions and disputes. Pass counts carry exact 95% intervals.

**What it can't show.** One run per model and bug is mostly luck: a model that solves a bug half the time passes or fails on a coin toss. It covers bug fixing in one harness, not building, review or assistant work.
