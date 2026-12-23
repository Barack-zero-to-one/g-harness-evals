# Correction of 2026-12-23: Codex ran GPT-6.3 Astra without its settings for that model

**We learned that both of our GPT-6.3 Astra coding runs used a Codex version that doesn't know the model.** Codex `0.165.0` fell back to generic settings in every try. The reports didn't say so.

**You should stop using our results as a reason to choose Codex for GPT-6.3 Astra.** We've withdrawn that advice. We don't know yet which harness is best for this model, and we aren't recommending another one in its place.

No measured number changed, no trial record or plan was edited, and no model was called for this correction.

## What happened

- **The warning:** the Codex log of every try says "Model metadata for `gpt-6.3-astra` not found. Defaulting to fallback metadata; this can degrade performance and cause issues." That is 156 of 156 tries in the [December 12 scoreboard](../../benchmarks/2026-12-gpt-6.3-astra-scoreboard/report.md). The [December 13 refresh](../../benchmarks/2026-12-openclaw-2026-12-10-astra/report.md) used the same Codex version, and all of its Codex logs have the same warning.
- **What the model received:** every request we recorded from Codex carried Codex's generic instructions. `apply_patch`, its tool for editing files, was missing from the list of tools offered to the model.
- **What still worked:** Codex could edit files. The model ran `apply_patch` through the shell and changed files that way in 143 of the 156 December 12 tries. Reasoning effort was `high`, as planned.

## What we don't know

- **Which way it moved the results.** Fallback settings may have cost Codex solved tasks, or helped it. Its pass rate and cost, and every comparison with it, could be too high or too low.
- **Whether it explains the refusals.** On December 12, Codex had none of the 40 refusals written as ordinary replies. Its different instructions could be part of the reason. We haven't tested that.

The other harnesses' own pass rates and costs don't depend on Codex, so this correction doesn't touch them.

## Which version knows the model

The list of models built into Codex has GPT-6.3 Astra in `0.177.3` and later, and not in `0.177.1` or earlier. We read it from Codex's source at 20 releases from `0.165.0` to `0.180.0`. We haven't run these tasks on a version that knows the model.

## What changed in our advice

| Where | Before | Now |
|---|---|---|
| [Recommendations](../../recommendations.md), harness for GPT-6.3 Astra | Codex | We don't know yet |
| [Recommendations](../../recommendations.md), coding through OpenClaw | GPT-6.3 Astra at high | The same. The row rests on OpenClaw's own runs, and its comparison with Codex now has a note |
| [Rankings](../../rankings.md) and [website](https://garrytan.github.io/g-harness-evals/) | Codex recommended | Advice withdrawn, with a note beside the measured numbers |

## How we checked

We read the raw logs of every Codex try, not only the version number: Codex's own output, and the requests it sent, as recorded by our proxy. The logs are private because they hold full transcripts and vendor prompts. The version is public in each report's results. We're now checking our other studies for the same problem, and will correct each one it affects.
