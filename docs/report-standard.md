# Research-First Report Standard

A reader should be able to reproduce a result, distinguish a measurement from its interpretation and see what evidence would change the recommendation. This is the reporting standard for published empirical studies and benchmark reports in `garrytan/g-harness-evals`.

**Scope:** Apply it to new empirical reports and staged conversions of existing reports. It never requires a paper, literature review or extra merge gate for routine engineering, infrastructure, tooling or documentation changes. Historical reports retain their original text until conversion. The [reports index](reports-index.md) and [backfill inventory](backfill-inventory.md) record their status.

## Three questions a skeptical reader should be able to answer in five minutes

1. **Can I reproduce every headline number without paying for inference?** Give the repository-root command `bun run verify --run <folder>`, the expected result and checksums for the committed inputs. This path costs $0 and needs no API keys.
2. **What did you observe, and what did you infer?** Present the frozen primary outcomes and preregistered verdict before exploratory comparisons, transcript diagnoses or proposed fixes.
3. **What would reverse the recommendation?** Specify the next test in advance: task design, numerical threshold and the result that would overturn the conclusion.

## Required eight-part structure

Start from the [report template](report-template.md). Put study metadata in YAML frontmatter, then the title, two or three plain takeaways and a `- **Settled:**` line. Keep affiliations out of the frontmatter: GitHub renders it above the report. Lead with the finding, the decision and the limitation most likely to change a reader's interpretation.

### 1. Abstract

State the question, intervention and baselines. Give the primary estimate, exact denominator, uncertainty interval or Holm-adjusted p-value, cost per solve and preregistered verdict. If the data cannot support a decision, say so.

### 2. Related work

Read and verify every source directly. Give the authors, exact title, year, venue or arXiv identifier and a live-checked URL or DOI. Explain which tasks, controls or metrics differ here. Omit any reference you cannot verify.

### 3. Methodology

- Describe one concrete task and what counts as success. Explain sampling, strata, pairing or randomization, task count `n`, repetitions `k`, total trials `N`, exclusions and the headroom needed to detect the specified difference.
- Name the clean baseline, interventions, pinned model and harness versions, settings, code commits and immutable container digests. Describe isolation, removal of later Git history, network restrictions, canaries and leak audits.
- Separate **preregistered primary analyses** and decision rules from **exploratory and post-hoc diagnostics**. Identify amendments and when they took effect.
- Explain controls and blinding. For model grading, report `(A,B)/(B,A)` order swaps, the cross-family majority panel, presented and mutually decided counts, raw and inverse-probability-weighted Cohen's `kappa`, abstentions and any missed calibration floor.

### 4. Results

Show primary and per-stratum tables, headroom and paired comparisons. Report numerators and denominators (`k/n`), task-clustered 95% confidence intervals, `pass^k` reliability where applicable, latency and both deployment and evaluation-inclusive costs per solved task. When trials remain unfinished, include horizon-censored survival statistics and the unfinished fraction.

Report nulls, losses, safety stops, errors and comparisons with too little variation alongside the estimates they qualify. Separate observed frozen outcomes from post-hoc failure diagnoses. A suspected grading error warrants a prospective correction, not an edit to a recorded outcome.

### 5. Threats to validity and affiliations

Give the strongest threats to internal, construct, grader, statistical and external validity. Address ceiling and floor effects, calibration sample size and limits on generalization. Name the responsible people and project, disclose prose assistance and direct readers to the verbatim affiliation statements at the end.

### 6. Replication and evidence tiers

Distinguish recomputing published statistics from collecting new observations. Give pinned commits, immutable image digests, permitted inputs, exact commands, expected outputs and unit-cost formulas. Put the detailed runbook in `reproduce.md`.

| Tier | What the reader can check | Required evidence |
|---|---|---|
| 1. Offline verification ($0 API) | Recompute headline numbers from committed records without keys. | Checksums, keyless rebuild and self-test commands, expected output and limits of the check. |
| 2. Live rerun (paid API) | Run the experiment again at the original pins, subject to the stated prerequisites. | Code and image pins, environment variable names only, exact CLI commands, list-price unit table, per-trial and per-solve formulas, and any access or replication limits. |
| 3. Private evidence (not published) | Identify evidence that cannot be inspected from the public checkout. | Describe each withheld archive, provider transcript collection, internal ledger or sealed task bank. Give its manifest SHA-256 and the reason for withholding it. |

### 7. Open questions, falsification test, and product disposition

Ask 2 to 4 unresolved empirical questions. Specify at least one follow-up design and the numerical result that would reverse the recommendation. Make clear what outcome would leave it unchanged. A proposed future test is not part of the original preregistration.

For every operational recommendation, include this compact **Product disposition** block. A decision is not evidence of deployment or independent verification.

| Field | Required content |
|---|---|
| `product_captain` | Product decision owner or owning track. |
| `disposition_ticket` | Existing issue tracking the decision. |
| `disposition` | Exact verdict and limited follow-up action. Preserve the frozen baseline and decision. |
| `acceptance_test` | Measurable threshold, safety conditions and scope required for promotion. |
| `rollback_trigger` | Specific divergence that requires immediate disablement or reversion, and how to do it. |
| `independent_verifier` | Independent owner responsible for checking the product change. |

### 8. Non-author reproduction check

Before the study or conversion merges, a verifier distinct from both the study author and the prose drafter runs the public offline instructions verbatim. Record identity, date, full commit SHA, commands, observed versus expected output, numbers and citations checked, caveats, deviations and verdict. Mark an unfinished check `PENDING`. Product verification in Section 7 does not replace this check.

## Roles, attribution, and review separation

Garry Tan and Harness Evals Contributors hold responsible authorship ([CITATION.cff](../CITATION.cff)). Record the exact model used for prose assistance in `prose_writer_model` and Section 5. Models are not authors. `openai/gpt-6.3-astra` assisted in drafting this standard from frozen public evidence.

1. **Prose drafter.** Work only from frozen public evidence and a verified citation list. Do not change receipts or verdicts. If policy or runtime constraints block the designated writer, preserve the bundle and report the blocker. Do not silently substitute a writer.
2. **Independent non-author verifier (required).** Reproduce every headline figure, check every citation URL and attribution, and audit denominators, statistical claims and caveats. Complete Section 8 before merge. Apply particular scrutiny when the study evaluates the drafter's model family. No self-grading.
3. **Cross-family methods critic (optional).** Use a separate critic for a contested design, a surprising causal claim or material statistical uncertainty. Routine reports and straightforward replications do not require a critique cycle.

Normal automated and human code and documentation reviews remain in force. These research roles do not change production review rules.

## Repository evidence rules and machine-checked invariants

- **Subjects and controls.** Base recommendations only on current frontier models. Older Sonnet and Haiku studies are archival appendix material, not verdicts. Include a plain, zero-add-on baseline and an automated leak audit for every harness or add-on evaluation.
- **Order and immutability.** Commit and push `PREREGISTRATION.md` before the first counted trial; the run doesn't wait for it to merge. Merge it before the results, in an earlier pull request and with a merge commit, so the commit the run names stays in `main`'s history. A run that opens a sealed held-out set still needs its plan merged first ([sealed-custody.md](sealed-custody.md)). Check with `bun runner/prereg/prereg.ts --public`. Never edit frozen `PREREGISTRATION.md`, `results/trials.jsonl`, `results/analysis.json`, `results/calibration-receipt.json`, `results/interim-gate.json`, `results/provenance.json` or `stage0-receipt.json`. Date and commit amendments before the trials they affect.
- **Grading.** Grade world state and evaluator-owned event logs, not the agent's reply. Report any reply rubric separately. Keep termination, grade and effects distinct. Where a rubric requires a model, use a cross-family judge, swap presentation order and calibrate against a 3-family model panel before counted trials. Disclose shortfalls.
- **Statistical evidence.** Show exact denominators, task-clustered bootstrap intervals, Holm family size and separating-task headroom (`runner/stats/headroom.ts`). A ceiling or floor is not a tie. Do not combine metrics into a composite or order overlapping estimates as ranks. Only the generator writes ranking tables, inside the markers in [rankings.md](rankings.md).
- **Metering and privacy.** Route every model call through the metering proxy and ledger at committed list prices (`runner/pricing/`). Publish unit prices, formulas and costs per trial or solve, distinguishing deployment from evaluation-inclusive USD/solve. Keep run totals, `spend-internal.md` and `## Spend (internal)` sections out of the public repository (`scripts/public-safety/check.ts`). Never publish secrets, personal data, sealed task contents or unredacted traces.
- **Decision line.** Every new `report.md` includes `- **Settled:** <decision or none>` for `bun runner/prereg/prereg.ts` ([methodology.md](methodology.md), item 16); a missing line only warns.
- **Lessons.** Every `report.md` in a run folder dated `2026-11-16` or later requires a level-2 `## Next time` heading and at least one `- <change>, because <reason>.` bullet (`tests/report-next-time.test.ts`). CI shows a warning when it is missing or incomplete and still passes, because it can be added after the merge. Keep this unnumbered section separate from the eight research sections.
- **Audit and archive.** Record a cross-family [grader audit](grader-audit.md) for model grading, or `grader-audit.na.json` for deterministic or sealed verifiers. Archive raw data with `scripts/archive/raw.ts` and link the manifest in `reproduce.md` ([archive guide](raw-archive.md)).
- **Keyless verification.** Provide `scripts/verify/runs/<folder>.json` for every reported run. `bun run verify --run <folder>` must print `MATCH` or a documented `KNOWN` ([verification guide](verify.md)).
- **Style and disclosures.** Use short sentences and active verbs. Avoid internal shorthand and em dashes. Never stamp the current repository version in Markdown outside `CHANGELOG.md`. End each report with `## Disclosures`, reproducing the exact required lines for every tested or featured subject with a known affiliation. Never put them in YAML or under the title.

## Feeding the scoreboard and findings index

1. For a plain-harness comparison on shared tasks, add an entry under `docs/scoreboard/entries/` following `scripts/scoreboard/schema.ts`. Build its paired costs with `bun scripts/scoreboard/paired-cost.ts`.
2. For each indexed study, add a row to `docs/scoreboard/reports.json` with `date`, `permalink_commit`, public `public_pr` where applicable, `report_standard` (`r170-pending` while Section 8 is pending; `r170` only once Section 8 is signed off, enforced by `scripts/scoreboard/build.ts`) and `replication_tier`. Use no numeric JSON values. `verdict_quote` must be an exact substring of `report.md`.
3. Run `bun scripts/scoreboard/build.ts` and `bun scripts/scoreboard/build-site.ts`. Commit the regenerated `docs/scoreboard.md`, `docs/rankings.md`, `docs/reports-index.md` and `docs/site/`.

## Pre-merge checklist for empirical study PRs

Complete this checklist in the PR description for each new study or report conversion:

- [ ] `bun run verify --run <folder>` prints `MATCH` or a documented `KNOWN`.
- [ ] All eight sections are complete: abstract, checked related work, methods separating planned and exploratory analyses, results with denominators, intervals, unit costs and nulls, threats and attribution, three replication tiers, open questions and reversal test, and independent reproduction. Operational recommendations include the product disposition.
- [ ] `bun scripts/public-safety/check.ts --base origin/main --head HEAD`, `bun scripts/scoreboard/build.ts --check`, `bun scripts/scoreboard/build-site.ts --check`, `bun runner/prereg/prereg.ts --public`, `python3 scripts/check-links.py` and `bun test ./tests/report-next-time.test.ts` pass.
- [ ] No private data, run totals or `spend-internal.md` appear publicly. Prices and costs use units, not run totals.
- [ ] Metadata, `- **Settled:**`, the exact `verdict_quote`, `## Next time` bullets with `, because `, the archive manifest link in `reproduce.md`, the grader audit or `grader-audit.na.json`, and closing disclosures are intact.
- [ ] An independent non-author completed Section 8 before merge, including commands, observed results, numbers, citations, caveats and deviations.

## Changelog

### 2026-12-23: a run no longer waits for its plan to merge

The plan has to be committed and pushed before the first counted trial, and merged before the results. Waiting for the merge delayed runs without making the plan any more fixed. Sealed held-out sets keep the old rule, because opening one can't be undone.

### 2026-12-22: a missing `Settled` line or Next time section only warns

Both can be added after a merge, so CI shows a warning and passes. The checks on numbers, verdict quotes and receipts still fail.

### 2026-12-14: adopt the eight-part Research-First Report Standard

Added the eight sections, study metadata, product disposition and distinct drafting, verification and optional critique roles. The standard makes claims and reversal criteria checkable while preserving existing verification, public-safety and preregistration requirements. It applies to empirical reports, not routine engineering changes.
