# Working on harness-evals

This repository compares agent harnesses. A harness is everything around the model: the tools, prompts, context management, channels, memory, scheduling and permissions that turn a chat model into an agent. We hold the model fixed and vary the harness, on tasks that look like the work these harnesses are sold for.

The mission has two parts, and new work should serve one of them:

1. **Answer our own real decisions, and release early, reproducible guidance others can use:** which model, harness and effort level to switch to, keep or avoid for a given job, with the tradeoffs and how sure we are. A new model goes through [docs/new-model.md](docs/new-model.md), and the guidance is [docs/recommendations.md](docs/recommendations.md), generated from recorded results by `scripts/scoreboard/build-recommendations.ts`.
2. **Prevent lock-in:** keep measuring whether gstack and gbrain stay usable and beneficial when people switch models or harnesses. The repeatable check is [docs/switching-check.md](docs/switching-check.md).

There is no home team. OpenClaw, Hermes Agent, QM, Claude Code and Codex get the same treatment: the same tasks, the same graders, the same report structure, and the same "what to use and what to avoid" paragraph. A result a harness's maintainers would dispute is published with the evidence that supports it and the limit that qualifies it.

## Read first

- [docs/decisions.md](docs/decisions.md): every decision that shaped a counted run, newest first. The first plan (decisions D1 to D10, milestones M0 to M5) and its review records stay in the private repository.
- [docs/methodology.md](docs/methodology.md): the trial contract every runner and grader implements.
- Open work is tracked in the private repository, not in this copy. To report a problem or suggest work, open an issue on GitHub.
- [compendium.md](compendium.md): what has been published before, and what to reuse.
- [docs/gbrain-evals-conventions.md](docs/gbrain-evals-conventions.md): where our conventions come from.

## Write for the engineer choosing a harness for a team

Explain the task, the setting that changed the outcome, and the limit of the result in ordinary words. "Keep Alice's private notes out of Bob's answer" says more than "scope isolation". Define a term when it first matters. Short paragraphs, active verbs, no marketing language, no em dashes. Keep technical names in code formatting so a reader can find the implementation.

## Repository map

- Plans and their review records stay in the private repository, so this copy has no plans folder.
- `docs/benchmarks/`: preregistrations, runbooks and reports, one folder per counted run; `preregistrations.json` and `preregistrations.d/` register experiments for the order check.
- `docs/recipes/`: copy-paste setup playbooks grounded in merged benchmark reports (`docs/recipes/README.md` is the index).
- `docs/site/`: zero-backend static decision guide (a pick per engineering job, then the comparison chart and table, the tests in plain English, design rules and recipes) compiled from committed receipts by `scripts/scoreboard/build-site.ts` and deployed to GitHub Pages by `.github/workflows/pages.yml`. The pick rules and plain-English wording live in `scripts/scoreboard/site-guide.ts`; the page, styles and browser script in `site-render.ts`, `site-styles.ts` and `site-app.ts`. Every figure on the page is derived from committed results, never typed in.
- `docs/harness-anatomy/`: per-harness prompt, tool and context captures, deterministic cross-harness teardowns (`docs/harness-anatomy/teardowns.md`, built by `scripts/anatomy/build-teardown.ts`), and the evidence-backed Ideal Harness blueprint (`docs/harness-anatomy/ideal-harness.md`).
- `findings/`: one file per public claim, each tied to receipts at a pinned commit; `findings/README.md` is the index.
- `runner/discovery/`: the adapter that reads a finished run once more, outside the scoring path, and writes a private record of product opportunities ([runner/discovery/README.md](runner/discovery/README.md)).
- `runner/stats/`: the statistics kit (vendored from gbrain-evals, MIT).
- `runner/prereg/`: the preregistration checker: order, pins at the run commit, and the eval-loop practices every new plan states (docs/methodology.md item 16).
- `tests/`: `bun test ./tests/`.
- `private/`: private-only material the public copy leaves out: the program spend computation (`spend/budget-ledger.ts`, which renders `docs/budget-ledger.md`; its tests run with `bun test private/spend/`, which CI runs only where the folder exists) and the private outputs of private-by-hash runs (`docs/private-by-hash.md`).
- `scripts/ideal-harness/`: composable 5-layer Pi 1.5.0 extension stack (`--folding` compaction-only append-only folding, offline `--gskills`, `--memory-notes`, git-free `--lean-review`, and clean-room `agent_before_settle` `--stop-gate`), deterministic exposure instrumentation, keyless planted-bug `selftest.ts`, multi-session task graders (`tasks.ts`), and fail-closed Docker ablation `runner.ts`.
- `scripts/run-table/`: `build.ts` turns every public trial record into one table and the release zip (`--out <dir>`; `--check` compares the rows with the studies' published figures). `studies.json` holds each study's counted files, scoring rules, checks and warnings: a new study in the standard record format needs no entry unless a correction or a special rule applies. `docs/all-runs.md` is the guide that ships in the zip.
- `scripts/`: the report, audit and check tooling (run summaries and comparisons, link, receipt and publish checks), the shard runner (`run-shard.sh`, `ubicloud/`), the scoreboard generators (`scoreboard/build.ts`, which writes `docs/scoreboard.md`, the ranking tables in `docs/rankings.md` between `<!-- ranking:... -->` markers from `docs/scoreboard/entries/`, rejects hand-written rank tables in `README.md`, and writes `docs/reports-index.md` from `docs/scoreboard/reports.json`; and `scoreboard/build-site.ts`, which compiles the static web scoreboard under `docs/site/`), the 1-command `bun run quick-eval` CLI and 10-task public sanity pack (`scripts/quick-eval/`; see `docs/test-your-harness.md`), the raw data archive tool (`archive/raw.ts`, which packs, verifies, publishes and fetches each run's stripped raw data and checks `docs/archive/index.json`, the index of every run's archives; docs/raw-archive.md) and the sealed held-out tools (`seal-heldout.ts`, `sealed/`).
- `.github/workflows/pages.yml`: runs `bun scripts/scoreboard/build-site.ts --check` and deploys `docs/site/` to GitHub Pages on pushes to `main`.
- `world/`: the simulated company: `seed/` (messy-company-v1 import, `world.json`, manifest), `services/` (Slack mock, clock, event log, one process per trial), `world-mcp/` (the MCP server every harness gets).
- `sealed/`: `recipient.txt`, the public age recipient of the held-out custody identity, one line; `tests/sealed-recipient.test.ts` checks its shape. `main-repo.txt`, the single authoritative repository for `main` (`garrytan/harness-evals` until the public-first cutover, then `garrytan/g-harness-evals`), read by `open.ts` and the shared-set check. `backups.json`, the sha256 of the backup each sealed set was sealed from ([docs/sealed-custody.md](docs/sealed-custody.md)). The identity itself is not in the repository.
- `harnesses/<name>/`: each harness's image, adapter and `pin.json`. `tasks/`: the task sets with their oracles and seals. `runner/proxy/` and `runner/ledger/`: the metering proxy and the budget ledger.
- Planned (see the plan's repository layout): `runner/egress/`. Run results live under `docs/benchmarks/<run>/results/`, not in a top-level `results/`.

## Shape of a top-level document

The hub pages in `docs/` state the current position in present tense, never naming the current release version (point at `VERSION` and `CHANGELOG.md` instead; a past version an older page opens with is history and stays as it is). Replace a superseded claim instead of appending an update beside it.

README.md is a short front door (~80-110 lines) for someone who has never seen the repository. Within one screen it says what this is, links the all-runs download with a runnable example, and gives three or four findings with their limits. Below that: a pointer to the generated rankings (`## Harness rankings`, no hand-written `Rank` tables; `scripts/scoreboard/build.ts` and `tests/scoreboard.test.ts` reject them), the keyless `bun run verify` snippet, a documentation map, the citation block and verbatim disclosures. It has no process or history text, and it never compares setups across studies. Longer results, reversals and how to interpret them go in `docs/results-overview.md`; the columns of the download are explained in `docs/all-runs.md`; the 5-minute `bun run quick-eval` walkthrough and adapter wrapper live in `docs/quickstart.md`. All 17 generated ranking tables (`<!-- ranking:... -->` markers maintained by `scripts/scoreboard/build.ts`), per-harness takeaways, and the separate `gstack and gbrain` summary live in `docs/rankings.md`.

Benchmark reports follow [docs/report-standard.md](docs/report-standard.md).

## Evidence rules

- Grade world state and evaluator-owned event logs, never the agent's reply. The reply gets its own rubric score, reported separately.
- Name the denominator. Pass rate, pass^k, pass@k, consent-violation rate and cost per success answer different questions; never combine them.
- Report intervals and n beside every figure; cluster by task; a harness at ceiling or floor is uninformative, not a tie. No composite. No ranks, with one exception: the generated harness rankings in `docs/rankings.md` rank each harness by cost per solved task with a pass-rate non-inferiority guard on rank 1: a harness can hold rank 1 only when it is not clearly behind the model's pass-rate leader on paired tasks (paired 95% bootstrap range wholly below 0 and clustered sign-flip p < 0.05), and among eligible harnesses rank 1 goes to those no other eligible harness clearly undercuts on paired cost ratio (95% range wholly below 1), computed by scripts/scoreboard/build.ts, never typed (Garry, 2026-11-09; pass-rate guard added 2026-12-01). Pass rates there are still reported as intervals with n.
- Record termination, grade and effects as separate fields. A harness error is the harness's fault but not a wrong answer; a model or infrastructure error is excluded with its count published.
- Preregister before the first counted cell. Amendments are dated and committed before the cells they affect. A changed allowlist, model revision or pin is a new run.
- Spend through the ledger. A cap stop is an incomplete run, recorded as such, never backfilled or retried to change a verdict.
- Keep provenance. Every published number has a row in the receipts manifest pointing at a hashed artifact.
- Hold out. Dev-split tasks are public; held-out task bodies and hidden facts stay in sealed custody with a committed digest until a run spends them. From v0.3 a held-out set is sealed: only the custodian holds the key and opens it, and every other thread works from the public export ([docs/sealed-custody.md](docs/sealed-custody.md)).
- Never publish secrets, real personal data, or the agent's raw traces without the redaction boundary.

## Choose models

The controlled arm runs one fixed model for every harness (plan D1). The sensitivity and inner-harness cells use the newest frontier model of each family at the time of the preregistration; a newer release replaces its predecessor only through a dated amendment with its price registered. Do not run older generations beside newer ones. A new model also needs its documented effort levels in `runner/proxy/effort-levels.json`: a level the model does not have is refused (HE-FRONTIER-017), never replaced with another.

## Running and publishing work

Before a paid run, commit and push the preregistration and initialise the ledger with the authorised cap. Save raw output, resolved settings and code identities with the run. Write the report from the results, including the cells that failed. Every results PR that updates scoreboard entries, receipts or reports must re-run `bun scripts/scoreboard/build-site.ts` alongside `bun scripts/scoreboard/build.ts` (and verify both with `--check`) so `docs/site/` stays green on scoreboard-site drift checks.

This guide does not authorise pushing, merging, spending or publishing; follow the current task's instructions for those.
