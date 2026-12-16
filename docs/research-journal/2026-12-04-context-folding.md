# 2026-12-04: Deterministic context folding cut cost per solve 28% at a 64K cap without losing solves

- **Date:** 2026-12-04 (published in PR #46 on 2026-12-07; folder `2026-11-30-context-folding`)
- **Study folder:** [docs/benchmarks/2026-11-30-context-folding/report.md](../benchmarks/2026-11-30-context-folding/report.md)
- **Evaluated models (exact IDs):** `anthropic:claude-opus-5-5`, `openai:gpt-6.2-sol` (with `claude-haiku-5-5` where used for compaction/housekeeping)
- **Harness & version:** OpenClaw `2026.11.12` (plain vs deterministic tool-output folding with `unfold(id)`, and GPT-6.2 Sol 85% budget warning + `context_compact`)
- **Status / verdict:** `KEEP` deterministic context folding under a 64K input cap (disclosed top-up; planned run alone gave no decision)

## 1. Question

When a coding agent runs under a tight 64K-token input cap, does replacing old tool outputs with compact digests plus an `unfold(id)` lookup (or giving the model an 85% warning and a `context_compact` tool) preserve solve rate while cutting cost per solve compared to OpenClaw's built-in summary compaction?

## 2. What changed our mind

**Under a 64K input cap, deterministic context folding held solve rate steady while cutting cost per solve by 28%, and self-triggered `context_compact` on GPT-6.2 Sol lifted solves while cutting cost per solve in half.**

- **Deterministic folding vs plain OpenClaw `2026.11.12` (602 pairs, 76 issues):** pass-rate difference **+0.7 pp `[-3.0, +4.5]`** (level), at **0.73x `[0.66, 0.80]`** cost per trial and **0.72x `[0.63, 0.82]`** cost per solve (-28%).
- **GPT-6.2 Sol 85% warning + `context_compact` (151 pairs, 76 issues):** pass-rate difference **+7.9 pp `[+0.7, +15.8]`** at **0.48x `[0.36, 0.62]`** cost per solve (-52%).

**Important procedural caveat:** In the initial planned run, 16 of 1,440 trials never executed, leaving the original planned run at **no decision**. The estimates above include a disclosed 16-trial post-data top-up; worst-case sensitivity bounds over those 16 trials preserved both cost-reduction decisions.

**Scope of this decision:** Use deterministic context folding (and `context_compact` with an 85% warning on GPT-6.2 Sol) when operating near or under a 64K input ceiling ([recipe](../recipes/context-folding.md)). This experiment does **not** prove a benefit when tasks fit comfortably inside a 200K to 1M context window without compaction pressure.

## 3. Observed behavior vs hypothesis

We hypothesized that OpenClaw's reactive full-history summarization loses exact tool outputs and wastes tokens repeatedly resending bloated stdout, whereas reversible per-output digests (`unfold(id)`) keep key facts reachable at far lower token volume.

World-state results confirmed the cost mechanism and revealed severe failure modes in plain OpenClaw `2026.11.12` under pressure: the two plain OpenClaw runs logged **29 harness errors**, **25 trials exceeding the 64K input limit**, and **2 failed compactions**. On GPT-6.2 Sol, adding an explicit 85% context warning with `context_compact` caused Sol to invoke compaction almost every time it approached the cap, preventing context-overflow crashes and lifting solves by +7.9 pp.

## 4. Model effect vs harness effect

- **Harness effect:** Replacing raw historical tool output with deterministic digests + `unfold(id)` reduced cost per solve to 0.72x without hurting solve rate and eliminated OpenClaw's compaction blowups at 64K.
- **Model effect:** GPT-6.2 Sol used an explicit self-compaction tool proactively when warned at 85% capacity (+7.9 pp, 0.48x cost/solve), showing strong tool-mediated context management when the harness surfaces budget pressure clearly.

## 5. Conditions & sample size

- **Task set:** 76 coding issues evaluated under an enforced **64K-token input limit**.
- **Sample size:** 1,440 trials planned (16 missing in initial run, completed via disclosed post-data top-up); 602 paired comparisons for deterministic folding and 151 paired comparisons for the GPT-6.2 Sol `context_compact` contrast.
- **Models & harness:** `anthropic:claude-opus-5-5` and `openai:gpt-6.2-sol` inside OpenClaw `2026.11.12`.
- **Grading:** Deterministic task tests; zero model-judge calls.

## 6. Limitations

- **64K artificial pressure:** Findings apply to tight-context regimes (or long sessions that hit compaction limits); they do not prove folding helps on short tasks inside 200K+ windows (indeed, adding folding inside [Ideal Harness v2](2026-12-13-ideal-harness-v2.md) on short 18-task Pi sessions raised cost without helping).
- **Disclosed 16-trial top-up:** Strict pre-specified accounting stopped at no decision before the top-up; confidence rests on worst-case bounds over the 16 topped-up trials.
- **Single host harness:** Tested inside OpenClaw `2026.11.12`, whose plain baseline had 29 harness errors and 25 cap overflows.

## 7. Counterexamples & nulls

- **Pass-rate null on deterministic folding:** Deterministic folding did not increase solve rate (+0.7 pp `[-3.0, +4.5]`); its win is purely cost per solve (0.72x) and avoiding compaction instability.
- **Counterexample at full context (later run):** In [2026-12-13: Ideal Harness v2](2026-12-13-ideal-harness-v2.md), layering folding with notes and review on Pi `1.5.0` without a 64K cap contributed to 1.51x higher cost per solve with no solve gain.

## 8. Pinned evidence & reproduction

- **Frozen evidence commit:** `9d426e83` ([PREREGISTRATION.md](../benchmarks/2026-11-30-context-folding/PREREGISTRATION.md), [report.md](../benchmarks/2026-11-30-context-folding/report.md), PR #46).
- **(a) Reproducing the analysis from archived results (offline, keyless, $0):**
  ```sh
  bun run verify --run 2026-11-30-context-folding
  ```
  Rebuilds the topped-up (`results/analysis/`) and as-preregistered (`results/analysis-as-preregistered/`) analyses deterministically offline from committed receipts with zero API keys. The worst-case missing-as-fail and missing-as-pass sensitivity bounds (`results/analysis-bound-missing-as-fail/` and `results/analysis-bound-missing-as-pass/`) are listed under `not_rebuilt` in `scripts/verify/runs/2026-11-30-context-folding.json` because their modified trial copies remain in the private raw archive (`raw-2026-11-30-context-folding`, linked in `reproduce.md`).
- **(b) Rerunning the underlying model experiment (paid API, live execution):**
  Requires live `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` credentials, OpenClaw `2026.11.12` containers, and metered API calls. See [reproduce.md](../benchmarks/2026-11-30-context-folding/reproduce.md) and [PREREGISTRATION.md](../benchmarks/2026-11-30-context-folding/PREREGISTRATION.md).

## 9. Corrections & linked updates

- **Copy-paste implementation guide:** [docs/recipes/context-folding.md](../recipes/context-folding.md).
- **Cross-study contrast:** Contrast with [2026-12-13: Ideal Harness v2](2026-12-13-ideal-harness-v2.md) on short uncapped sessions. No post-publication errata recorded as of 2026-12-16.

## 10. Next test

Test deterministic context folding on long-horizon coding trajectories that naturally exceed 128K to 200K tokens on OpenClaw `2026.12.10` and Pi `1.5.0` without an artificial 64K cap, measuring whether the 28% to 52% cost-per-solve savings survive at real frontier context lengths.
