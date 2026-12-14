---
study_id: "<run-id>"
repo: "garrytan/g-harness-evals"
status: "draft"
preregistration: "docs/benchmarks/<folder>/PREREGISTRATION.md (<preregistration-commit-sha>)"
frozen_evidence_ref: "<commit-sha-or-release-tag>"
prose_writer_model: "<exact-model-id-or-human>"
non_author_verifier: "pending"
reproduction_check: "pending"
date: "<YYYY-MM-DD>"
---

<!-- Copy to docs/benchmarks/<folder>/report.md for an empirical study only. This is not a requirement for routine engineering PRs. -->
<!-- Replace placeholders and remove instructions before publication. Keep affiliation statements only in the closing Disclosures section. -->
<!-- Use offline-verified, live-rerun-verified or private-evidence-noted only for evidence actually checked. Keep status "pending-non-author-verification" and reports.json report_standard "r170-pending" until an independent non-author completes Section 8. -->
<!-- openai/gpt-6.3-astra assisted in drafting this template. Report the assistance actually used for this study, not the template's provenance. -->

# <Plain, specific study title> (<run-id>)

- **<What worked, for whom, and by how much.>** <Give the denominator, uncertainty and action the evidence supports.>
- **<What failed or remains undecided.>** <Give the number and explain what the limitation rules out.>

- **The lesson this run is after:** <One falsifiable question.>
- **Answer:** **<One sentence that includes the main caveat.>**
- **Verdict:** <Exact frozen decision and its practical meaning. Preserve the indexed verdict quotation verbatim.>
- **Settled:** <Decision the experiment settled, or none.>
- **Status:** <Publication status, results PR, independent check status and grader audit status or reason not applicable.> [Report standard](../../report-standard.md) · [Grader audit](../../grader-audit.md) · [Glossary](../../glossary.md)
- **Verify offline ($0, no API keys):** `bun run verify --run <folder>` → <expected output and number of comparisons>.

## 1. Abstract

<In one paragraph, state the question, intervention, plain baseline and primary comparator. Give the primary estimate, numerator and denominator, task-clustered 95% CI, Holm-adjusted p-value where applicable and whether tasks could distinguish the setups. Include deployment and evaluation-inclusive USD/solve with intervals, the preregistered verdict and its strongest limitation.>

## 2. Related work

<Explain the closest prior result, what remains unresolved and how this study changes the tasks, controls or metrics. Read every source directly. Omit any citation whose metadata or destination you cannot verify.>

- <Verified authors> (<year>). <Exact title>. <Venue or arXiv identifier>. <Live-checked DOI or URL>. <Specific relevance or contrast.>

## 3. Methodology

### Design and controls

- **Task and outcome:** <Show one concrete case. Define the world state or evaluator-owned events that count as success, not the agent's claim.>
- **Sample and assignment:** <Selection, strata, exclusions, pairing or randomization, tasks n, repetitions k, total trials N and planned interim checks.>
- **Intervention and baselines:** <Clean install with zero add-ons, changes by setup, model IDs, effort settings, harness versions, code pins and immutable container digest.>
- **Isolation and contamination:** <Network restrictions, removal of later Git history, held-out custody where relevant, canaries, self-tests and leak audits.>
- **Grading and calibration:** <Deterministic checks. If judged, name the cross-family judges, blinding, (A,B)/(B,A) swaps, 3-family majority panel, presented and decided counts by setup, raw and inverse-probability-weighted Cohen's kappa, abstention rate and missed floors.>

### Preregistered primary analyses

<Identify the frozen PREREGISTRATION.md, merge commit and dated amendments. Define the contrasts, denominators, headroom floor, margin, multiplicity family, uncertainty method, reliability and safety conditions, cost formulas, censoring horizon and exact decision rule. Identify planned secondary analyses separately.>

### Exploratory and post-hoc diagnostics

<List every additional comparison, sensitivity analysis or transcript diagnosis. Identify when it was proposed and what it can and cannot establish. Do not revise the frozen rule.>

## 4. Results

### Observed frozen outcomes and nulls

<Identify the committed inputs and analysis. State eligible, excluded and unfinished counts. Define the unit of clustering, interval method and direction of differences.>

| Model | Setup | Solved / N (95% CI) | `pass^k` / tasks (95% CI) | Deployment USD/solve (95% CI) | Evaluation-inclusive USD/solve (95% CI) | Latency (s) | Safety stops / infrastructure errors |
|---|---|---|---|---|---|---|---|
| <model> | <setup> | <count/N, rate, CI> | <count/n, rate, CI> | <estimate, CI> | <estimate, CI> | <median, p90> | <counts and denominators> |

<If any trials remain unfinished, report the unfinished fraction, horizon-censored survival estimates and restricted mean. Label unreached quantiles. Separate safety defects from provider stops.>

#### Headroom and paired comparisons

| Model | Paired tasks | All pass | All fail | Separating tasks / minimum | Room vs margin | Decision |
|---|---|---|---|---|---|---|
| <model> | <n> | <n> | <n> | <n / floor> | <points> | <enough room or inconclusive> |

| Contrast | Paired trials (tasks) | Solve difference, pp (95% CI) | Raw p | Holm p | `pass^k` difference (95% CI) | Cost/solve ratio (95% CI) | Decision |
|---|---|---|---|---|---|---|---|
| <intervention minus reference> | <N (n)> | <estimate, CI> | <p> | <p> | <estimate, CI> | <estimate, CI> | <rule and result> |

#### Per-stratum results and exceptions

<Show the frozen table for each stratum, including exact numerators and denominators. Report every null, loss, ceiling, floor, non-separating comparison, safety stop and infrastructure error. Explain which criteria passed or failed without speculating about causes.>

### Post-hoc failure diagnoses (explanatory only; frozen verdict unchanged)

<For each explanation, identify the task and attempt, the recorded event and the inference. Mark private evidence explicitly. State an alternative explanation or a test that could distinguish it. Do not rescore trials.>

## 5. Threats to validity and affiliations

- **Internal:** <Confounds, operational deviations, exclusions and sensitivity to how failures were counted.>
- **Construct and grader:** <What the score measures or misses, grading defects, calibration limits and shared biases.>
- **Statistical:** <Independent sample size, power, ceiling or floor effects, multiplicity and uncertainty.>
- **External:** <Limits on transfer to other tasks, repositories, workloads, models or versions.>
- **Attribution:** Garry Tan and Harness Evals Contributors are responsible for this work ([CITATION.cff](../../../CITATION.cff)). Prose-drafting assistance: <exact model ID and scope of assistance from frozen public evidence, or none>. Models are not authors. See [Disclosures](#disclosures).

## 6. Replication and evidence tiers

<Give the companion reproduce.md path and repository-root instructions. Distinguish a public rebuild from new data collection. See [verification](../../verify.md) and [raw archives](../../raw-archive.md).>

### Tier 1. Offline verification ($0 API, no keys)

<State the public evidence commit, dependencies, input paths and expected SHA-256 digests. Supply checksum and self-test commands, expected counts and any known discrepancies.>

```sh
bun run verify --run <folder>
```

<Expected MATCH or documented KNOWN, files rebuilt, numbers compared, exit status and what the verifier does not check.>

### Tier 2. Live rerun (paid API)

<Pin the execution commit and immutable image. Give required environment variable names only, any calibration or access prerequisites, exact CLI commands and output paths. Link the committed list-price table and state per-trial and per-solve scaling formulas, including failed attempts. Never report run totals.>

### Tier 3. Private evidence (not published)

<Identify raw transcripts, proxy records, ledgers and any sealed banks by archive or manifest SHA-256. Explain why each is private and which claims require it. Distinguish unavailable evidence from evidence that does not exist.>

## 7. Open questions, falsification test, and product disposition

### Open questions

<!-- Include 2 to 4 unresolved empirical questions. -->

- <What result might change under a different task distribution or control?>
- <Which competing explanations remain consistent with the evidence?>

### Pre-specified falsification / reversal test

<Specify a prospective design before collecting new results. Name the tasks, minimum separating sample, controls, repetitions, exact statistical, calibration and safety thresholds, and the outcome that would reverse the recommendation. State what would leave it unchanged.>

### Product disposition

<!-- Required for every operational recommendation. Record a decision, not a claim that the change has shipped. -->

| Field | Value |
|---|---|
| `product_captain` | `<owning-product-track>` |
| `disposition_ticket` | `<existing-issue>` |
| `disposition` | <Exact verdict and scoped next action preserving the frozen baseline.> |
| `acceptance_test` | <Measurable threshold, scope and safety conditions before adoption.> |
| `rollback_trigger` | <Divergence requiring immediate disablement and the revert mechanism.> |
| `independent_verifier` | `<independent-product-verification-owner>` |

## Next time

<!-- Required for run folders dated 2026-11-16 or later. Keep at least one bullet in the exact form below. -->

### What we would change if we ran this again

- <change>, because <reason>.

### Ideas to improve the evaluation

- <change>, because <reason>.

## 8. Non-author reproduction check

**PENDING.** An independent verifier, distinct from both the study author and prose drafter, must complete this section before merge. Update the frontmatter to match the completed check.

- **Verifier:** <identity and basis for independence>
- **Date and commit checked:** <YYYY-MM-DD>, `<full-commit-sha>`
- **Public commands run verbatim:** <exact checksum, offline verification and self-test commands>
- **Observed vs expected outputs:** <actual digests, exit codes, counts and comparison with expected results>
- **Evidence checked:** <headline numbers, table entries, denominators, intervals, decision rules, caveats, citation metadata and live URLs>
- **Deviations and verdict:** <describe discrepancies or state none; record PENDING, PASS or FAIL>

## Disclosures

<!-- Copy the exact required lines for all tested or featured subjects here, and nowhere else. -->
