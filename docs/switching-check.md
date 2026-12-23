# The switching check: do gstack and gbrain survive a new model or harness?

When a team changes its model or its harness, the tools layered on top can stop working, or keep working and stop helping. This page is the check we repeat for [gstack](https://github.com/garrytan/gstack) and [gbrain](https://github.com/garrytan/gbrain) whenever one of those changes, so a team can switch without being held in place by its own setup.

- **Two questions, two answers.** "Does it work here?" and "does it help here?" are measured and reported apart. A layer can install cleanly and add nothing.
- **Same tasks, one change.** Each comparison runs the same tasks with and without the layer, in the same harness, on the same model and effort level.
- **A failure goes to its owner.** Every break becomes a report the product's maintainers can reproduce, and it stays open until a retest passes.

This check uses tools the repository already has. It adds no new spend of its own: the first question needs no model calls, and the second runs only inside a study with its own approved cap.

## When to run it

Run it when a model the guidance covers is released or replaced, when a harness ships a version people will upgrade to, or when gstack or gbrain changes how it installs or reaches the model. A release that changes none of these needs no new check.

## Question 1: does it work here?

No model calls, no provider keys. A scripted model stands in for the real one, so this tests the install, the route and the harness, not whether a real model would choose to use the tool.

| Layer | Check | What passes |
|---|---|---|
| gbrain | the [install canary](install-canary.md), `scripts/install-canary/run.sh` | Claude Code, Codex, OpenClaw and Hermes each install it by its own guide, list its tools, save a fact and read it back |
| gstack | `scripts/frontier-harbor/gstack-check.sh` | Claude Code, Codex and Hermes each start with the pinned build installed and its skills visible to the model |
| Either, new model id | the cell effort sweep in `tests/frontier-harbor-replay.test.ts` | the harness's real program sends the model and the effort level it was told to, on every request |

Report each as **works**, **broken** or **not tested**, with the harness version, the layer version and the date. "Not tested" is never written as "broken".

## Question 2: does it help here?

This needs real model calls, so it needs an approved cap and a plan committed and pushed before the first counted run. The plan is merged before the results are ([methodology](methodology.md), items 11 and 16).

1. Pick tasks where the plain setup sometimes fails. If it always passes or always fails, no layer can show a difference ([why headroom matters](methodology.md)).
2. Run each task with and without the layer in the harness people use now. Then repeat both on the new model or harness. That gives four groups: old with, old without, new with, new without.
3. For each model and harness, compare the two groups task by task: tasks passed, cost for each solved task, time, and unsafe actions. Failed and timed-out runs stay in the counts.
4. Report **helps**, **hurts**, **no clear difference** or **not tested**, with the number of tasks and the range. "No clear difference" on a few tasks is not proof that the layer is harmless or useless.

To ask the separate question of whether the new model itself does as well as the old one inside the same harness, use [`scripts/model-swap.ts`](../scripts/model-swap.ts). It pairs two models on the same tasks and says whether one is better, whether they are within 10 points, or whether the data can't tell. The [Particle-1 study](benchmarks/2026-11-09-particle-swap/report.md) is a worked example. For gains and losses from the layers themselves, the current results are in [rankings.md](rankings.md#gstack-and-gbrain).

## What happens to a failure

1. **Reduce it.** Find the smallest case that still fails, and check that the same case passes without the layer. If it fails both ways, the harness or the model changed, not the layer.
2. **Send it to the product's owner** as an issue on the public repository, [gstack](https://github.com/garrytan/gstack/issues) or [gbrain](https://github.com/garrytan/gbrain/issues). Include the harness and its version, the model and effort level, the layer's commit, the exact commands, what happened and what should have happened.
3. **Retest the fix** with the same case at the fixed commit, and link the result on the issue. Only then change "broken" to "works".

A layer that no longer helps on a new model is reported the same way. The guidance then says to leave it off for that job, even though both are Garry Tan's own projects.

## What this check does not show

- A pass on question 1 does not mean a real model will use the tool. In several runs an installed layer was never opened ([rankings.md](rankings.md#gstack-and-gbrain)).
- A result holds for the versions, tasks and effort level named beside it. It does not carry over to the next model.

## Changelog

### 2026-12-23: a run no longer waits for its plan to merge

The model comparison needs a pushed plan before the first counted run, and a merged one before its results.

### 2026-12-22: page added

Wrote down the repeatable check behind the second half of the project's mission: gstack and gbrain should stay usable, and worth using, when people change models or harnesses. It links the existing install checks, the model comparison script and the published results.
