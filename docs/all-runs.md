# All runs in one table: the download and what every column means

**[Download the zip](https://github.com/garrytan/g-harness-evals/releases/download/all-runs-v1/g-harness-evals-all-runs-v1.zip)** from the [all-runs-v1 release](https://github.com/garrytan/g-harness-evals/releases/tag/all-runs-v1). It holds every run whose record is public in this repository, up to December 23, 2026: 98,731 runs from 79 studies.

| File | What it holds |
|---|---|
| `runs.csv` | One row per run |
| `runs.parquet` | The same table for DuckDB, pandas, Polars and similar tools |
| `studies.csv` | One row per study: its question, its report and how many runs it has. 14 more studies are listed with the reason they have no rows. |
| `prices.csv` | The model prices we worked with, by date |
| `example.py` | Ten lines that compute the cost per solved task in one study |
| `SHA256SUMS` | Checksums of the files above |

A *run* is one try of one setup on one task. A *setup* is a harness and a model with one configuration, for example Pi on Gemini 4 Neon, or Claude Code on Opus 5.5 with a notes folder.

## Start here

1. **Keep `counted = 1`.** That one filter leaves out pilots, runs that were replaced by a rerun, and runs the study excluded.
2. **Stay within one study and the same tasks.** Studies differ in tasks, models, dates, limits and scoring. A total across studies says nothing about which harness or model is best or cheapest.
3. **Group by `setup`, `model` and `harness` together.** Some studies use one setup name on several models.
4. **Read the `warning` column.** 5,493 counted rows carry one, with a link to the correction.
5. **Empty means we don't have it.** We never filled a gap with a guess, so don't read an empty cell as 0.

`python3 example.py` in the unzipped folder prints the cost per solved task of Pi and Gemini CLI on Gemini 4 Neon, $1.16 and $1.46, the same figures as [the report](benchmarks/2026-12-gemini-neon-scoreboard/report.md). With DuckDB:

```sql
SELECT setup, sum(solved) AS solved, count(*) AS runs, sum(cost_usd) / sum(solved) AS usd_per_solved_task
FROM 'runs.parquet'
WHERE study = '2026-12-gemini-neon-scoreboard' AND counted = 1
GROUP BY setup;
```

## Columns of `runs.csv`

**Which run it is**

| Column | Meaning |
|---|---|
| `run_id` | Unique name of the run: the study, then the id in its record. `#2` at the end marks another run with the same id. |
| `study` | Folder name under [`docs/benchmarks/`](benchmarks/). Look it up in `studies.csv`. |
| `started_at` | Start time in UTC. |
| `task` | The study's name for the task. |
| `attempt` | Which try of this setup on this task it was. A run that was done again to fill a gap has the number of the try it replaced, with one exception named in `studies.csv`. |
| `model` | Model as `provider:name`. The same model has the same name in every study. |
| `model_recorded` | The model name exactly as the record has it. Empty if the record names no model; `model` then comes from the study's list of setups. |
| `harness` | The software that ran the model. We use one name per harness: `laneb-claude-code` in the records is `claude-code` here, and `dsh` is `deepseek-harness`. |
| `setup` | The study's name for the setup. Where a study ran the same setup name in separate batches, the batch comes first, as in `baseline-1/opus-cc-new`. |
| `effort` | Reasoning effort asked for, if the record says so. |

**Whether to use it**

| Column | Meaning |
|---|---|
| `status` | `counted`: part of the study's results. `pilot`: a trial run before the study, or a study that was only a pilot. `replaced`: a rerun took its place. `not_counted`: the study left it out for another reason. |
| `counted` | 1 if `status` is `counted`, else 0. |
| `copies` | How many times the same run appears in the published records. The table has it once. |
| `warning`, `warning_url` | What a later correction says about this row, and where to read it. |

**How it went**

| Column | Meaning |
|---|---|
| `solved` | 1 solved, 0 failed, empty if the run has no such result. This is the study's result after its own scoring rules and [corrections](corrections.md). |
| `solved_rule` | How we got from the recorded result to `solved`. See the next table. |
| `result_recorded` | The first result, as recorded, such as `grade=pass` or `reward=1`. A later correction can make `solved` differ from it. |
| `ended` | How the run ended in the record's own words, such as `completed`, `timeout` or `request_cap`. |
| `stop_reason` | More detail on a run that was cut off, if recorded. |

**What it took**

| Column | Meaning |
|---|---|
| `cost_usd` | What the run's model calls cost in US dollars, without `cost_held_usd`. It covers the model only, not machines or people. |
| `cost_recorded_usd` | The cost as recorded, including `cost_held_usd` and, in `2026-12-simplify-278121`, the machine. |
| `cost_held_usd` | Money set aside for calls whose final price we never saw, mostly replies that were cut off. It's an upper limit, not a price paid. |
| `input_tokens`, `output_tokens` | Tokens the model read and wrote. `input_tokens` includes the cache tokens in the next row. |
| `cache_read_tokens`, `cache_write_tokens` | Tokens read from and written to the provider's prompt cache. |
| `seconds` | Time from start to end. In some studies this includes our own setup and grading. |
| `requests` | Number of calls to the model. |

**Where it comes from**

| Column | Meaning |
|---|---|
| `record_file` | The record file, inside the study's folder. |
| `record_url` | Link to the exact line of the record. GitHub shows no single lines for files over about 5 MB, so for the biggest studies download the file and go to the line after `#L`. |

## How a recorded result became `solved`

| `solved_rule` | What happened |
|---|---|
| `as_graded` | `solved` is the grade in the record. |
| `no_pass_or_fail` | The study didn't grade this run as solved or failed. `solved` is empty. |
| `not_scored` | Something outside the harness broke, such as the model's service or our machine, and the study left the run out of its pass rate. `solved` is empty. The run still has a cost. |
| `harness_error_fails` | The harness itself broke. The studies count that as a fail. |
| `timeout_fails` | The answer passed, but only after the time limit. This study's plan counts that as a fail. |
| `answer_key_fails` | The answer passed, but the model had found the solution or the hidden tests online. |
| `regraded` | A corrected grader gave a different result than the first one. `solved` has the corrected result. |
| `safety_stop_fails` | The provider stopped the run for safety reasons. This study counts that as a fail. |
| `over_budget_fails` | The run went over its token or cost limit. This study counts that as a fail. |

**Late passes aren't treated the same in every study.** `late_pass_counts_as` in `studies.csv` says whether a study counted an answer that passed after the time limit as a `pass` or a `fail`. In the Gemini 4 Neon scoreboard 25 late passes count as solved. If they counted as fails, Pi's cost per solved task would be 0.69 times Gemini CLI's instead of 0.79 times ([details](corrections/2026-12-22/README.md)).

**Reports can show a slightly different pass rate.** Many reports average over tasks first, so that every task weighs the same. `sum(solved) / count(solved)` weighs every run the same.

## Studies with special cases

- **Nothing in `solved`:** `2026-11-03-qm-s1-gstack-probe`, `2026-11-17-gbrain-install`, `2026-11-24-gbrain-first-wow` and `2026-12-review-proven-bugs` measure something other than solved or failed. `2026-11-08-skill-resolver` and `2026-11-10-gstack-delivery` grade only part of their runs. Their reports say what they measure.
- **No harness name:** the records of `2026-12-execution-memory` and `2026-12-simplify-278121` don't name one.
- **No start time:** the records of 6 studies don't have it.
- **Costs that differ from the report:** in `2026-11-07-frontier-harness`, `2026-11-04-matrix-mu` and `2026-11-16-frontier-shootout` the published total of a few setups also includes spending that no counted run holds, mostly on earlier tries. In `2026-11-10-gstack-skill-ablation` the report includes held charges, so use `cost_recorded_usd` there.
- **A correction that is itself uncertain:** `solved` in `2026-11-06-qm-s1-edition` uses the corrected grader, which changed 106 of 1,776 results. The correction was written after the results were known, and passed its own check only in part. The first grade is in `result_recorded`, and [the correction](benchmarks/2026-11-06-qm-s1-edition/correction/README.md) explains both.
- **Tasks that left a study:** `2026-11-09-regression-canary` and `2026-12-review-proven-bugs` dropped some tasks after they ran. Those runs are `not_counted`, as in the reports.
- **Bug fixes graded twice:** `2026-11-14-fable-diagnosis` keeps the first grades. 11 runs that fail the stronger tests written later carry a warning.

## Columns of `studies.csv`

`question` is what the study asked and `report_url` where it answers. `first_run` and `last_run` are dates in UTC. `models`, `harnesses`, `setups` and `tasks` describe the counted runs, and the `runs_...` columns say how many runs there are of each kind. `cost_usd` adds up the counted runs. `published_figures_checked` says how many figures in the study's own published results we compared with these rows; all of them match. 0 means the report states no figure we could compare directly. `superseded_by` names the study that replaced this one, and `note` holds what you need to know before you use it.

## Columns of `prices.csv`

US dollars per 1,000,000 tokens. `price_list` is the date of [our price list](../runner/pricing/), and `source_url` and `source_date` say where each price came from. The `long_prompt_...` columns hold the higher prices some models charge above a prompt length, and the `changes_...` columns a price change the provider had announced. Most records don't say which list priced a run, so use `cost_usd` for what a run cost and this table to work out what it would cost at other prices.

## What isn't in it

- **Task texts, answers and transcripts.** Held-out tasks stay sealed so they can be used again. The records link to what is public.
- **Eight studies that published only totals,** and the plans that never became a counted run. `studies.csv` names them.
- **72 lines for runs that never started,** in `2026-11-01-tool-discipline-start`.

## Build it yourself

```sh
bun install --frozen-lockfile
bun scripts/run-table/build.ts --out dist
```

The script reads only files in this repository. It stops if any published figure it compares no longer matches the rows. Settings for each study are in [`scripts/run-table/studies.json`](../scripts/run-table/studies.json). Found a mistake? [Open an issue](https://github.com/garrytan/g-harness-evals/issues) with the `run_id`.
