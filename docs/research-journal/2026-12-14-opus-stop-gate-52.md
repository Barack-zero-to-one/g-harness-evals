# 2026-12-14: Standalone cross-family stop-gate reversed its 18-task promise on 52 tasks

- **Date:** 2026-12-14 (additive errata added 2026-12-16)
- **Study folder:** [docs/benchmarks/2026-12-opus-stop-gate-52/report.md](../benchmarks/2026-12-opus-stop-gate-52/report.md)
- **Evaluated model (exact ID):** `anthropic:claude-opus-5-5` (coding subject, `output_config.effort=high`, `thinking.type=adaptive`); observer model: `google:gemini-4-neon` (reasoning effort high, fail-open)
- **Harness & version:** Pi `1.5.0` (plain vs `scripts/ideal-harness/extension.ts` + `layers/stop-gate.ts`, max 2 reminders)
- **Status / verdict:** `KEEP` plain Pi `1.5.0` (scoped strictly to this standalone prose LLM stop-gate configuration)

## 1. Question

Does adding a standalone cross-family stop-gate observer (`google:gemini-4-neon`) before Pi `1.5.0` lets `anthropic:claude-opus-5-5` finish a task raise coding solve rate or lower cost per solved task on 52 Terminal-Bench 2.1 development tasks?

## 2. What changed our mind

**The earlier 18-task promise reversed on the larger 52-task test.** In [Ideal Harness v2](2026-12-13-ideal-harness-v2.md), adding a stop-gate to Pi `1.5.0` on Opus 5.5 gave a descriptive **+11.1 percentage-point** hint on 18 tasks (26/36 vs 22/36 solves). When we tested a cross-family `gemini-4-neon` stop-gate across all 52 Terminal-Bench 2.1 tasks (208 counted attempts), that configuration showed no demonstrated aggregate solve-rate improvement and raised cost per solved task significantly:

- **Solve rate:** `opus-stop-gate` solved **81/104 (77.9% `[67.3%, 87.5%]`)** vs plain Pi **88/104 (84.6% `[75.0%, 93.3%]`)**, a paired difference of **-6.73 pp `[-13.46, +0.00]`** (sign-flip `p = 0.0915`, two-sided bootstrap `p = 0.0549`; 10 discriminating tasks: 2 tasks better, 8 worse, 42 tied).
- **Consistency (`pass^2`):** **38/52 (73.1%)** vs **42/52 (80.8%)**, difference **-7.69 pp `[-17.31, +0.00]`**.
- **Cost per solved task:** **$0.68 `[$0.48, $0.92]`** vs **$0.54 `[$0.33, $0.80]`**, a paired ratio of **1.26x `[1.02x, 1.67x]`** (bootstrap `p = 0.0303`; +25.9% higher cost per solve).
- **Latency:** median wall time rose from **163.5 s** to **249.4 s** (+86.0 s).

**Scope of this decision:** We reject **this specific configuration** (a standalone prose LLM stop-gate observer running `gemini-4-neon` inside Pi `1.5.0` on `claude-opus-5-5` without deterministic verifier execution). This experiment does **not** prove that all stop gates, test-backed completion checks, or other observer models hurt performance.

## 3. Observed behavior vs hypothesis

The hypothesis was that a cross-family reviewer inspecting the agent's closing transcript would catch incomplete work before exit and nudge Opus 5.5 to finish broken solutions.

In practice, event logs and committed telemetry showed the opposite failure profile:

- **High observer activity, low net rescue yield:** The observer ran **119 checks across 89/104 trials** (120 proxy requests including 1 in-flight timeout on `overfull-hbox` attempt 1; 0 observer errors or observer refusals; mean observer latency 25.6 s; 15.3% of stop-gate trial spend). It sent reminders on **30 trials** (26 passes, 4 fails).
- **Missed real failures:** Across committed `telemetry.jsonl`, **6 failing attempts** were checked and approved by the observer without a reminder (4 paired losses where plain Pi passed: `query-optimize` a1, `make-doom-for-mips` a1, `install-windows-3.11` a2, `model-extraction-relu-logits` a2; plus 2 both-fail ties: `filter-js-from-html` a1, `video-processing` a1).
- **Reminded regressions vs rescues:** Three reminded attempts (`sanitize-git-repo` a1 and a2, `pytorch-model-cli` a1) failed where plain Pi passed. Only two reminded attempts (`configure-git-webserver` a1, `video-processing` a2) passed where plain Pi failed. A post-merge audit of the private Tier-3 raw archive found that `video-processing` a2 already had its passing file on disk with zero post-reminder code edits, leaving **1 confirmed code-edit rescue** across all 26 reminded passes (see [additive errata](../corrections/2026-12-16-opus-stop-gate-52/README.md)).

## 4. Model effect vs harness effect

- **Harness effect:** The stop-gate extension itself added $0.0808 per trial in direct observer spend, reduced main-model prompt-cache hit rate slightly (92.8% vs 94.1%), increased median trial duration by 52.6%, and pushed timeouts from 4 to 7 (1 with an observer request in flight).
- **Observer-model shift (cannot be separated cleanly on the 18 shared tasks):** `2026-12-ideal-harness-v2` used same-family `anthropic:claude-opus-5-5` as its stop-gate observer, while this run switched to cross-family `google:gemini-4-neon`. Because no same-family Opus observer setup ran in this 52-task study, this run cannot separate how much of the 18-task shift came from changing the observer model vs run-to-run variance on those 18 tasks.
- **Provider refusal effect (model-level):** Both setups hit **9/104 (8.7%)** terminal Anthropic safety refusals on the exact same biology and cryptanalysis tasks. Excluding terminal safety-blocked pairs (95 pairs, 48 tasks), the paired solve gap stayed **-7.37 pp `[-14.74, -1.04]`** at **1.26x `[1.02x, 1.68x]`** cost per solve.

## 5. Conditions & sample size

- **Task set:** 52 public Terminal-Bench 2.1 development tasks (pinned commit `d49e28f1e4dd`), 2 attempts per task per setup, **208 counted trials** (0 excluded, 0 answer-key lookups flagged).
- **Subsets frozen before launch:** 18 tasks shared with `2026-12-ideal-harness-v2`, 34 fresh tasks not in `ideal-harness-v2`, and 29 untouched tasks never inspected during harness tuning.
- **Models & settings:** Main coding model `anthropic:claude-opus-5-5` (`effort=high`, adaptive thinking) in Pi `1.5.0`; stop-gate observer `google:gemini-4-neon` (`effort=high`, `maxOutputTokens=24576`, `timeout_ms=420000`, fail-open, max 2 reminders).
- **Grading:** Deterministic Docker pytest verifiers inside each task container; zero model-judge calls. Evaluation cost equals deployment cost.

## 6. Limitations

- **Development task set, high baseline ceiling:** Plain Pi already solved 84.6% of all attempts (and 92.6% excluding provider safety blocks), leaving only 5.8 percentage points of upward headroom above plain Pi across the 52 tasks.
- **Only one observer architecture tested:** The observer read conversation transcripts in prose and did not execute unit tests or inspect workspace diffs directly.
- **Borderline solve-rate p-value:** While the cost-per-solve penalty cleared `p = 0.0303`, the aggregate solve-rate difference (-6.73 pp, sign-flip `p = 0.0915`) did not cross a two-sided 0.05 sign-flip threshold on its own; the `KEEP` decision rests on failing both the solve-lift gate and the cost-per-solve non-inferiority gate.
- **Trace-level rescue audit relies on private Tier-3 archive:** Committed public JSONL receipts verify the 6 checked-and-approved fails and 26 reminded passes, whereas confirming zero code edits in `video-processing` a2 required reading the private raw transcript archive.

## 7. Counterexamples & nulls

- **34 fresh-task counterexample (no degradation, higher cost):** On the 34 tasks not present in `ideal-harness-v2`, `opus-stop-gate` solved **62/68 (91.2%)** vs plain Pi **61/68 (89.7%)**: **+1.47 pp `[-2.94, +5.88]`**, sign-flip `p = 1.0` (only 3 discriminating tasks: 2 tasks better, 1 worse). Even on this favorable slice, cost per solve was significantly higher at **$0.48 vs $0.37 (1.32x `[1.04x, 1.75x]`, bootstrap `p = 0.0193`)**.
- **29 untouched tasks (exact tie, higher cost):** Both setups solved **54/58 (93.1%)** with 0 discriminating tasks, while stop-gate cost **1.25x `[0.99x, 1.70x]`** per solve ($0.47 vs $0.37).
- **18 shared tasks (where the reversal concentrated):** Plain Pi rose from 22/36 (61.1%) in `ideal-harness-v2` to **27/36 (75.0%)** here, while `opus-stop-gate` fell from 26/36 (72.2%) to **19/36 (52.8%)**, giving **-22.22 pp `[-36.11, -8.33]`** (exact sign-flip `p = 0.0156`; 0 tasks better, 7 worse).

## 8. Pinned evidence & reproduction

- **Frozen study plan & execution commit:** `46890912987b29a8f0f8ba3ac7afe38872c8cbca` ([PREREGISTRATION.md](../benchmarks/2026-12-opus-stop-gate-52/PREREGISTRATION.md), [report.md](../benchmarks/2026-12-opus-stop-gate-52/report.md), PR #90 merged at `b931dcdb`).
- **(a) Reproducing the analysis from archived results (offline, keyless, $0):**
  ```sh
  bun run verify --run 2026-12-opus-stop-gate-52
  ```
  Deterministically rebuilds [analysis.json](../benchmarks/2026-12-opus-stop-gate-52/results/analysis/analysis.json) and [analysis.md](../benchmarks/2026-12-opus-stop-gate-52/results/analysis/analysis.md) from committed `trials.jsonl` and `telemetry.jsonl`, comparing all **1,039 numbers** without API keys or network calls. Does not re-execute model inference or inspect private raw transcripts.
- **(b) Rerunning the underlying model experiment (paid API, live execution):**
  Requires live `ANTHROPIC_API_KEY` and `GEMINI_API_KEY` credentials, Harbor `0.24.0` Docker execution, and metered API calls (observed rates: $0.4558/trial plain, $0.5281/trial stop-gate). See exact pins, SHA-256 digests, and launch commands in [reproduce.md](../benchmarks/2026-12-opus-stop-gate-52/reproduce.md).

## 9. Corrections & linked updates

- **Additive errata (2026-12-16):** [docs/corrections/2026-12-16-opus-stop-gate-52/README.md](../corrections/2026-12-16-opus-stop-gate-52/README.md) documents four post-merge clarifications without altering frozen `report.md` or any published numeric score: the observer-model shift from `ideal-harness-v2`, all 6 checked-and-approved failures in `telemetry.jsonl`, the 2026-12-16 private Tier-3 archive audit (`raw-opus-stop-gate-52-2026-12`) revising `report.md:232`'s qualitative rescue narrative on `video-processing/a2` from 2 code-edit rescues to 1 (noted as Tier-3 only, not verifiable from Tier-1 JSONL alone), and the two post-verification commits (`4bb54303`, `29f0dba5`) merged in PR #90.
- **Prior study:** [2026-12-13: Ideal Harness v2](2026-12-13-ideal-harness-v2.md) (source of the earlier 18-task +11.1 pp descriptive hint).

## 10. Next test

If completion checking is revisited on coding tasks, test a **deterministic, zero-LLM-token stop hook** (for example, running the workspace's own tests or lint command and reporting concrete non-zero exit output) on a harder, lower-ceiling task set rather than a prose-reading LLM observer. Until such a test clears solve-rate and cost-per-solve bars, plain Pi `1.5.0` remains the default.
