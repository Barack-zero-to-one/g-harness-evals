# When a new model comes out

One command, `bun scripts/model-release/cli.ts`, takes a new model from its announcement to a published result. It keeps the steps in order, so the result can be early without being careless:

1. A plan is fixed before any run.
2. A quick run gives the first numbers.
3. Someone who didn't write the plan checks them.
4. The checked numbers are published as an early release.
5. A fuller rerun goes through the same check and updates the same page. It can start as soon as the quick run is recorded.

**No run waits for a check, a review or a merge.** The independent check comes before publishing, not before running.

**It can't spend money by itself.** Only `run` starts paid work, and it refuses until someone with the authority to spend has approved a cap for that exact plan.

## The steps

| Step | Command | What it won't do |
|---|---|---|
| Announce | `announce anthropic:claude-opus-5-6 --source <provider's page>` | start a second study for a release it already knows, however the model id is spelled |
| Plan | `plan <model> --file plan.json` | accept an effort level the model or harness doesn't support, a model with no price, or a high estimate above the cap |
| Approve | `approve <model> --cap-usd 40 --by "<name>"` | carry over to a changed plan |
| Quick run | `run <model> --stage quick` | start without an approved cap and a committed plan, or run a stage twice |
| Check | `check <model> --stage quick --by "<name>" --by-model openai:gpt-6.3-astra --verdict pass --note "<what they checked>"` | accept the plan's author, or a model from the same company as the one tested |
| Early release | `release <model> --stage quick` | publish results that are unchecked, failed their check, or changed since |
| Full rerun | the same `run`, `check` and `release` with `--stage full` | start before the quick run is recorded, be released before the early release, or replace the early numbers (they stay on the page) |

`status <model>` prints the next step. `verify` checks every committed study, and the test suite runs it, so a page with no passing check fails CI even if someone wrote it by hand.

Everything lives in `docs/model-releases/<model>/`: `release.json` (what happened and when), `plan.json` (the plan as frozen), `quick.jsonl` and `full.jsonl` (one row per planned run) and `README.md` (the page, generated from the other files). Commit and push the plan before the quick run, and commit the folder after each step. Merge the plan before the results, in an earlier pull request. Two people who announce the same model on two branches write the same path, so Git shows the clash.

## Before the plan

A new model needs two rows, each read from the provider's own page: its price in a new dated table (`runner/pricing/`), and its effort levels in `runner/proxy/effort-levels.json`. Without them, `plan` stops and says which is missing.

An effort level the model doesn't have is refused. Pass `--record-unsupported` to keep it in the plan instead: it is listed on the page as unsupported and never run. No other level is put in its place.

## The plan

```json
{
  "schema": "model-release-plan/1",
  "author": "Who wrote it",
  "question": "The decision this should settle",
  "jobs": { "bug-fix": "Fix a contained bug" },
  "tasks": [{ "id": "checkout-tax-rounding", "job": "bug-fix" }],
  "setups": [
    { "id": "opus-medium", "harness": "claude-code", "model": "anthropic:claude-opus-5-6", "effort": "medium" },
    { "id": "opus-high", "harness": "claude-code", "model": "anthropic:claude-opus-5-6", "effort": "high" }
  ],
  "stages": {
    "quick": { "tasks": ["checkout-tax-rounding"], "tries": 1 },
    "full": { "tasks": ["checkout-tax-rounding"], "tries": 3 }
  },
  "estimate_usd": { "low": 1, "likely": 2, "high": 4 },
  "cap_usd": 5,
  "decision": {
    "switch": "The result that would make us switch",
    "keep": "The result that would make us stay",
    "unknown": "The result that would leave it open"
  },
  "runner": ["bash", "path/to/run.sh"]
}
```

**Use the job ids in [docs/recommendations/jobs.json](recommendations/jobs.json)** where they fit. Released results fill that job's row on the [recommendations page](recommendations.md) once `bun scripts/scoreboard/build-recommendations.ts` rebuilds it. A new job needs a row there.

A study with its own plan and report reaches the page too. Once its results are checked and merged, add a line to `studies` in the same file: `plan` (a JSON file with the `setups` and `tasks` shown here), `results` (rows in the format below), `report` and `released` (the date). Add `left_out` for a broken task, with the reason, `notes` for a sentence beside a job, and `summary` to give the study its own section. Every setup in the plan needs a row for each try, with `not_run` for a run that never happened: a setup with no rows at all or an uneven number of tries is refused, and so is a second row for one run. A setup that is missing from only some of its jobs is not caught, so check that yourself. A run where another model answered or another effort level was sent is kept out of the pass count, and the row says how many runs were not counted.

Include the setup people use today beside the new model, on the same tasks. Pick tasks a strong model sometimes fails: if every setup passes everything, the run can only compare cost and speed.

## The runner

`run` starts the plan's `runner` command and gives it:

- `MODEL_RELEASE_RUNS`: a file with the setups and the planned runs.
- `MODEL_RELEASE_OUT`: where to write one JSON row per finished run.
- `BRAINBENCH_BUDGET_USD`: what is left of the approved cap.

**The runner has to make its paid calls through the [budget ledger](cost-projection.md)**, which reads that variable and stops at it. This command checks that a cap was approved; the ledger is what enforces it on each call.

A row looks like this: `{"setup":"opus-high","task":"checkout-tax-rounding","try":1,"outcome":"pass","timed_out":false,"usd":0.09,"wall_s":12.4,"model_answered":"claude-opus-5-6","effort_sent":"high","unsafe_actions":0}`. `outcome` is `pass`, `fail`, `error` (the harness broke), `not_scored` (the provider or your own machine broke) or `not_run`. Leave `unsafe_actions` out when the task has no check for them, and the page says "not checked". It never counts as zero. Harbor's `trials.jsonl` works as it is. It can show an unsafe action, but not that somebody checked and found none, so its other runs read "not checked".

**Every planned run stays in the record:**

- Failed, timed-out and broken runs count as not passed, even when their tests passed. A run that passed but did something unsafe counts as failed. Nothing is retried, and a second row for the same run is refused.
- A run the provider or our own machine broke is listed as not scored, and kept out of the pass count.
- A run that never started, for example because the cap was reached, is listed as never run.
- A run where another model answered, or another effort level was sent, is listed as a wrong setting and kept out of the pass count.
- What any of these runs spent still counts in the setup's cost.

**A run with no recorded cost stops the next paid stage.** It may have spent money before it was lost, so read the total from the ledger and run `approve` again with `--spent-usd`. A runner that knows a run never started should write its row with `"outcome":"not_run","usd":0`.

If the runner finishes but its results weren't recorded, use `record` with its output file. Don't run the stage again.

## Results that already exist

`replay <model> --stage quick --from trials.jsonl --of "<where they came from>"` takes recorded results through the same steps at no cost. The page says it is a replay, and that the plan came after the results.

## Early release or quick look?

A **quick look** ([methodology](methodology.md), item 16) answers an internal question and publishes no number. An **early release** publishes numbers, so it needs the fixed plan and the independent check on this page, and it is labelled early until the full rerun replaces it.

## Changelog

### 2026-12-23: a late or broken run never counts as passed

Says that a run which timed out or broke doesn't count as passed even when its tests passed. The command used to count it as passed. No release had been published with it.

### 2026-12-23: a run no longer waits for a check or a merge

The full rerun can start once the quick run is recorded. Before, it waited for the quick results to be checked and released. Publishing still needs the independent check, and the early numbers are still released first. The plan has to be pushed before the first run, and merged before the results.

### 2026-12-23: studies with their own plan and report

Says how such a study reaches the recommendations page and which rows are refused or not counted. A run nobody checked for unsafe actions reads "not checked", never zero.

### 2026-12-22: page added

Added with `scripts/model-release/`, so every promising new model gets the same path to early, checked guidance.
