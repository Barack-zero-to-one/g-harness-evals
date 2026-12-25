# harness-evals

**When the model and the tasks stay the same, how much does the harness change what an AI agent can solve, and what each solved task costs?** A harness is the software around the model: its instructions, tools, memory and access rules. Claude Code, Codex, OpenClaw and Pi are harnesses. We run the same tasks through several of them and publish every record, including the results that went against our own projects.

## Download every run

**[Download all runs in one zip](https://github.com/garrytan/g-harness-evals/releases/download/all-runs-v1/g-harness-evals-all-runs-v1.zip)** (9 MB, [release page](https://github.com/garrytan/g-harness-evals/releases/tag/all-runs-v1)): about 98,700 runs from 79 studies, one row per run, as CSV and Parquet. Each row names the study, task, model, harness, setup, result, cost, tokens and time where we have them, and links to its original record. The zip also has a table of studies, our price lists and [a guide to every column](docs/all-runs.md).

What did one solved task cost in two setups of the same study?

```python
import csv

STUDY, SETUPS = "2026-12-gemini-neon-scoreboard", ["neon-pi", "neon-gemini-cli"]
with open("runs.csv", encoding="utf-8", newline="") as file:
    runs = [r for r in csv.DictReader(file) if r["study"] == STUDY and r["counted"] == "1"]
for setup in SETUPS:
    mine = [r for r in runs if r["setup"] == setup]
    cost, solved = sum(float(r["cost_usd"] or 0) for r in mine), sum(r["solved"] == "1" for r in mine)
    print(f"{setup}: {solved} of {len(mine)} runs solved, ${cost / solved:.2f} per solved task")
```

It prints $1.16 for Pi and $1.46 for Gemini CLI. **Compare setups only within one study and on the same tasks.** The studies differ in tasks, models, dates and time limits, so totals across studies say nothing about which harness is best or cheapest.

## What we found

- **On the same model, Pi solved coding tasks for less than Gemini CLI did.** On Gemini 4 Neon it cost [$1.16 per solved task against $1.46](docs/benchmarks/2026-12-gemini-neon-scoreboard/report.md), with pass rates of 74.0% and 76.9%. *Limits: one model, 52 public tasks, and tries that passed after the time limit count as solved.*
- **Plain notes helped agents return to a project.** Told to keep notes in the repository, agents scored [more than 40 percentage points higher](docs/benchmarks/2026-12-return-to-project/report.md) on memory checks than without them. *Limits: 24 tasks and a secondary comparison, and Codex ran on [fallback settings](docs/corrections/2026-12-23/README.md) for its model.*
- **gbrain remembered more of a week of team chat than plain notes did.** It passed [94 of 120 memory checks against 47](docs/benchmarks/2026-11-22-always-on-week/report.md), and none passed without memory. Only 11 of 40 tries passed every required check with gbrain, 6 with notes. *Limits: Claude Opus 5.5 in Claude Code only, 10 public tasks, and gbrain saved every message by itself while the notes setup had to choose what to write.*
- **A short file of lessons beat our own memory tool.** A curated `LESSONS.md` solved [91.9% of tries at $0.056 each; gbrain solved 82.8% at $0.132](docs/benchmarks/2026-12-execution-memory/report.md). *Limits: 30 groups of tasks, and the file still fit in one read at 100 past cases.*
- **Adding gstack and gbrain together cost three to four times as much per solved ticket, with no clear gain.** That was over [12 tickets in a row](docs/benchmarks/2026-12-always-on-engineer/report.md). *Limits: the study stopped early, and two bugs in our runner cut 104 of 150 runs short.*

[More results, reversals and how to read them](docs/results-overview.md) · [What to use now, by job](docs/recommendations.md) · [Corrections](docs/corrections.md)

## When to use gbrain, and when a file is enough

**A file is enough when one project's notes fit in it.** Returning to a repository, notes and gbrain [tied in Claude Code, and gbrain lost in Codex](docs/benchmarks/2026-12-return-to-project/report.md). The same goes for [lessons that fit in one read](docs/benchmarks/2026-12-execution-memory/report.md) and for questions that [name the person or company they are about](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-11-23-weekly-outcome-line.md), where file search found nearly every answer.

**Try gbrain when:**

- An assistant has to [remember days of chat](docs/benchmarks/2026-11-22-always-on-week/report.md).
- Questions are [worded differently from the notes](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md). gbrain beat file search on two of four models, and the other two showed no clear difference.
- [Some pages are private](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-12-05-readme-refresh-v060806-permissions.md). gbrain kept them out of what the agent read and plain files didn't, at several times the cost per task. Access for each person wasn't tested.

In the last two tests the agent saw more gbrain tools than a default Claude Code install gives it.

## Harness rankings

[Generated tables](docs/rankings.md) compare harnesses on the same model and tasks, and the [interactive scoreboard](https://garrytan.github.io/g-harness-evals/) shows pass rate against cost. Both are built from the committed records.

## Check a result yourself

You need Git, Bun `1.4.3+` and Python 3, and no API key. After the install, the check runs offline.

```sh
git clone https://github.com/garrytan/g-harness-evals.git
cd g-harness-evals
bun install --frozen-lockfile
bun run verify --run 2026-12-simplify-278121
```

Expect `MATCH`: 2 published files rebuilt and **1,047 numbers compared**. This checks the analysis against the committed records. It does not run the models again or check the graders ([limits](docs/benchmarks/2026-12-simplify-278121/reproduce.md)). `bun scripts/run-table/build.ts --out dist` builds the download the same way.

## Documentation map

- **Research:** [research journal](docs/research-journal/README.md), [reports index](docs/reports-index.md), [findings](findings/README.md), [methodology](docs/methodology.md), [report standard](docs/report-standard.md), [backfill inventory](docs/backfill-inventory.md), [glossary](docs/glossary.md) and <a id="corrections"></a>[docs/corrections.md](docs/corrections.md).
- **Choosing a setup:** [recommendations by job](docs/recommendations.md), [recipes to copy](docs/recipes/README.md), [when a new model comes out](docs/new-model.md) and [the switching check](docs/switching-check.md) for gstack and gbrain.
- **Running it:** [quickstart](docs/quickstart.md), [offline verification](docs/verify.md), [container replication](docs/replicate.md) and [testing your own harness](docs/test-your-harness.md).
- **Harness design:** [anatomy](docs/harness-anatomy/README.md), [teardowns](docs/harness-anatomy/teardowns.md) and [Ideal Harness](docs/harness-anatomy/ideal-harness.md).
- **Sister project:** the [gstack-evals research journal](https://github.com/garrytan/gstack-evals/blob/main/docs/research-journal/README.md) ([overview](https://github.com/garrytan/gstack-evals#research-journal)) covers workflow skills and review prompts.
- **Contributing:** [checks and contribution policy](CONTRIBUTING.md).

## How to cite

Use [CITATION.cff](CITATION.cff) for the MIT-licensed software. For an empirical result, also identify the study and frozen commit from the [reports index](docs/reports-index.md).

```bibtex
@software{gharnessevals,
  author = {Tan, Garry and {Harness Evals Contributors}},
  title = {{g-harness-evals}: Controlled Empirical Benchmarks of {AI} Agent Harnesses},
  year = {2026},
  url = {https://github.com/garrytan/g-harness-evals},
  license = {MIT}
}
```

Garry Tan and Harness Evals Contributors are responsible for this work. `openai/gpt-6.3-astra` assisted with drafting the [results overview](docs/results-overview.md) from frozen public evidence, not as an author.

## Disclosures

gstack is Garry Tan's own project.

gbrain is Garry Tan's own project.

Disclosure: QM is a project of Y Combinator, which Garry Tan runs.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Hermes.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

Disclosure: OpenAI is now the key benefactor of OpenClaw, and OpenClaw's creator, Peter Steinberger, works for OpenAI.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
