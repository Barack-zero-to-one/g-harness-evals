# YYYY-MM-DD: Short plain-English title stating the main takeaway or reversal

- **Date:** YYYY-MM-DD
- **Study folder(s):** link to `../benchmarks/<folder>/report.md`
- **Evaluated model(s) (exact IDs):** `<provider:model-id>` (list observer/judge models separately; write `unpinned (legacy)` if a legacy run omitted exact pins)
- **Harness & version(s):** `<Harness version or commit>` (plus add-on version/commit if tested)
- **Status / verdict:** `KEEP` / `CUT` / `FIX-METHOD` / `INCONCLUSIVE` (scoped tightly to tested setup)

> Use plain English throughout. No em dashes, no unexplained internal jargon, and no eval-total or program-total dollar figures (report cost per solved task, cost per trial, and paired cost ratios with 95% confidence intervals). Never mutate a frozen report when adding a correction; link an additive note under `docs/corrections/`.

## 1. Question

State the concrete engineering or scientific question in one to three short sentences, naming the decision the experiment was designed to inform.

## 2. What changed our mind

Lead directly with the answer, and lead with any reversal first when a larger or cleaner study overturned an earlier hint. State the primary numbers with exact denominators, 95% confidence intervals, and paired cost per solve. Scope the conclusion tightly to the exact configuration tested.

## 3. Observed behavior vs hypothesis

Compare what we expected before running against what the world-state grader and event logs actually showed. Include key behavioral mechanisms (tool calls, reminders, timeouts, safety blocks, or failure modes) rather than raw summary tables.

## 4. Model effect vs harness effect

Separate what came from the underlying model (capability, refusal policy, sensitivity to prompt length) from what came from the harness (truncation limits, hooks, memory store, orchestration loop, or add-on version). State clearly when model and harness cannot be separated in this run.

## 5. Conditions & sample size

List exact task set (public dev vs sealed held-out), task count, attempts per task, total counted trials, discriminating task count, exact model IDs, exact harness and add-on versions, reasoning/effort settings, and grading mechanism.

## 6. Limitations

State the concrete limits of what this study can prove: ceiling or floor effects, task-set visibility, provider safety blocks, timeouts, power limits (minimum detectable difference), or unmeasured edge cases.

## 7. Counterexamples & nulls

Preserve every important null result, non-significant slice, subgroup reversal, or counterexample that complicates the headline takeaway. Include exact counts and confidence intervals so future readers do not overgeneralize.

## 8. Pinned evidence & reproduction

Explicitly separate offline analysis verification from a live paid rerun:

- **Frozen study plan & execution commit:** `<12-char or full SHA>` (link to `../benchmarks/<folder>/PREREGISTRATION.md`, `../benchmarks/<folder>/report.md`, and PR #N)
- **(a) Reproducing the analysis from archived results (offline, keyless, $0):**
  ```sh
  bun run verify --run <folder>
  ```
  State exact `verify` output (`MATCH`, `ARCHIVED` requiring `--fetch-archives`, `self_check` only, or `CAN'T REBUILD`, since `verify` exits 0 on all of them) and what it does not re-execute.
- **(b) Rerunning the underlying model experiment (paid API, live execution):**
  Requires live provider API credentials, pinned runner/Docker setup, and metered model calls. Follow the pinned coordinates, unit-cost rates, and launch commands in `../benchmarks/<folder>/reproduce.md` and `../benchmarks/<folder>/PREREGISTRATION.md`.

## 9. Corrections & linked updates

Link every dated erratum, re-grading, follow-up study, or sister-repository entry that updates or qualifies this note. Write "None recorded as of YYYY-MM-DD." if none exist yet.

## 10. Next test

Name the single sharpest follow-up experiment or engineering fix that would falsify or extend this conclusion, and state what would stay unchanged if it is not run.
