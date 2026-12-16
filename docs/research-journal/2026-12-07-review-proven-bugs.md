# 2026-12-07: gstack /review caught +13.5 pp more proven bugs in Claude Code, but noisy "clean" controls left false alarms undecided

- **Date:** 2026-12-07 (synthesizing the November and December real-bug review series)
- **Study folders:** [docs/benchmarks/2026-12-review-proven-bugs/report.md](../benchmarks/2026-12-review-proven-bugs/report.md), [docs/benchmarks/2026-11-review-real-bugs/report.md](../benchmarks/2026-11-review-real-bugs/report.md), and [stage2/report.md](../benchmarks/2026-11-review-real-bugs/stage2/report.md)
- **Evaluated models (exact IDs):** `anthropic:claude-opus-5-5`, `particle:particle-1`, `openai:gpt-6.2-sol` (December); `claude-opus-5-5`, `gpt-6.1-sol`, `particle-1` (November; code-reading judge check used `google:gemini-4-neon` and `openai:gpt-6-astra`)
- **Harnesses & versions:** December pinned Claude Code `2.1.312`, Codex `0.172.0`, QM (plain comparison), and `gstack v1.105.4.0` (`PREREGISTRATION.md:34-37`); November tested Claude Code and OpenClaw with `gstack v1.99.3.0` (`/review` and `/ship` panel)
- **Status / verdict:** `INCONCLUSIVE` overall in December (recall win proven, false-alarm control floor missed); November Stage 1 narrowed to recall-only `KEEP` by 2026-11-25 correction

## 1. Question

Does telling a coding agent to run gstack's `/review` workflow catch more real, proven bugs on external public pull requests than a plain code-review prompt (or multiple plain passes at equal spend) without flooding developers with false alarms?

## 2. What changed our mind

**gstack `/review` reliably raised bug catch rate in Claude Code on both Opus 5.5 and Particle-1, yet two independent benchmark flaws kept false-alarm precision from being proven cleanly.**

- **December 2026 (141 proven-bug PRs across 83 external repos):**
  - **Claude Code + `claude-opus-5-5`:** `/review` caught **35.5%** vs **22.0%** plain, **+13.5 pp `[+8.6, +18.5]`** (Holm `p = 0.00030`). Even against four pooled plain Opus reviews ($1.39/bug PR), `/review` stayed ahead.
  - **Claude Code + `particle-1`:** `/review` caught **31.9%** vs **20.6%** plain, **+11.3 pp `[+5.3, +17.9]`** (Holm `p = 0.0020`).
  - **Codex + `gpt-6.2-sol`:** **+3.5 pp** (small, not a clear lift).
  - **Why the December verdict stayed `INCONCLUSIVE`:** Out of 48 PRs curated as "clean" controls for the false-alarm test, **25 actually contained proven bugs**, leaving only 23 clean controls against the required floor of 40.
- **November 2026 (54 external bug PRs + 15 decoys, corrected 2026-11-25):**
  - Stage 1 on Claude Code + Opus 5.5 delivered **+18.5 pp `[+9.1, +28.2]`** blocking recall over one plain pass.
  - Stage 2 showed eight plain passes matched `/review`'s recall (0.0 pp `[-11.3, +10.7]`) only by emitting **1.00 false alarm per clean PR vs 0.07** for `/review`, while `/ship`'s panel trailed `/review` (-7.4 pp `[-15.1, 0.0]`).
  - **Major correction (2026-11-25):** A blind third-model check (`gemini-4-neon`) agreed with the code-reading defect judges at only **kappa 0.26 to 0.46** (below the 0.60 reliability bar), while agreeing on bug matching at **kappa 0.98**. Stage 1's verdict was narrowed to **recall-only `KEEP`**, demoting false-blocker numbers on bug PRs to descriptive status.

**Scope of this decision:** Use gstack `/review` in Claude Code when you want higher bug-catch recall on real PR diffs; do not assume the same lift transfers automatically to Codex or OpenClaw, and treat bug-PR false-alarm rates as unconfirmed until verified against a larger audited clean-PR bank.

## 3. Observed behavior vs hypothesis

We expected structured review checklists in `/review` to catch more subtle real bugs than an open-ended "review this PR" prompt, and we expected real merged PRs without bug-fix follow-ups to serve as clean false-alarm controls.

The recall hypothesis held strongly in Claude Code across two separate bug sets (54 bugs in November, 141 bugs in December) and even transferred to budget `particle-1` (+11.3 pp). The surprise was how hard it is to measure **review precision** rigorously: (1) real-world "clean" PRs routinely hide real bugs (25 of 48 clean controls failed audit), and (2) cross-family LLM judges agree almost perfectly (kappa 0.98) on whether a review found a known ground-truth bug, but disagree sharply (kappa 0.26 to 0.46) when asked whether an *extra* review comment is a real defect or a false alarm.

## 4. Model effect vs harness effect

- **Harness effect:** In Claude Code, explicitly invoking `/review` lifted recall by +11.3 to +13.5 pp across both a frontier model (`claude-opus-5-5`) and a budget model (`particle-1`), showing the checklist workflow itself drives recall when the harness executes it cleanly.
- **Model-plus-harness effect:** Codex on `gpt-6.2-sol` (+3.5 pp in December) and OpenClaw on `gpt-6.1-sol` or `particle-1` (null in November Stage 2) did not reproduce Claude Code's recall lift, showing that review workflow gains depend strongly on the host harness and model pair.

## 5. Conditions & sample size

- **December study (`2026-12-review-proven-bugs`):** 141 proven-bug PRs from 83 external repositories plus 48 intended clean controls (23 remaining clean after bug audit); Claude Code (`claude-opus-5-5`, `particle-1`) and Codex (`gpt-6.2-sol`).
- **November study (`2026-11-review-real-bugs`):** 54 external bug PRs + 20 home-field PRs + 15 clean decoys across Stage 1 and Stage 2; Claude Code (`claude-opus-5-5`) and OpenClaw (`gpt-6.1-sol`, `particle-1`).
- **Grading:** Ground-truth bug recall verified against known fix commits (kappa 0.98 cross-family judge agreement); extra-finding defect validity audited by blind third-model `gemini-4-neon` check (kappa 0.37 on Stage 1, failing the 0.60 bar).

## 6. Limitations

- **Unverified false-alarm bound:** Neither study established a confirmatory false-alarm bound on bug PRs (November's code-reading judge failed inter-model reliability; December's clean control bank dropped to 23 < 40 after discovering 25 real bugs inside it).
- **Incomplete harness version pinning:** December's report header did not record exact Claude Code / Codex CLI patch versions beside model IDs (flagged in [Browse by Harness](by-harness.md)).
- **Sister-repo division:** Workflow-specific gstack skill ablations live in [garrytan/gstack-evals Research Journal](https://github.com/garrytan/gstack-evals/blob/main/docs/research-journal/README.md).

## 7. Counterexamples & nulls

- **Codex + GPT-6.2 Sol (+3.5 pp):** Did not replicate Claude Code's double-digit recall lift.
- **OpenClaw on GPT-6.1 Sol and Particle-1 (November Stage 2):** `/review` showed no measurable gain (`FIX-METHOD`).
- **`/ship` review panel vs `/review` (November Stage 2):** Found fewer bugs than `/review` alone (-7.4 pp `[-15.1, 0.0]`).

## 8. Pinned evidence & reproduction

- **Frozen commits:** December PR #46 (`9d426e83`, [report.md](../benchmarks/2026-12-review-proven-bugs/report.md)); November (`7c2c79fa`, [report.md](../benchmarks/2026-11-review-real-bugs/report.md) and [stage2/report.md](../benchmarks/2026-11-review-real-bugs/stage2/report.md)).
- **(a) Reproducing the analysis from archived results (offline, keyless, $0):**
  ```sh
  bun run verify --run 2026-12-review-proven-bugs
  bun run verify --run 2026-11-review-real-bugs
  ```
  `2026-12-review-proven-bugs` deterministically rebuilds its published recall and clustering outputs offline (`MATCH`, 3 steps, 0 API keys). `2026-11-review-real-bugs` currently has an empty-step verify recipe and prints `CAN'T REBUILD` (inspect its frozen `report.md`, `results/`, and `docs/corrections/2026-11-25/README.md` directly).
- **(b) Rerunning the underlying model experiment (paid API, live execution):**
  Requires live `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `PARTICLE_API_KEY`, and `GEMINI_API_KEY` credentials and metered API calls. Follow [reproduce.md](../benchmarks/2026-12-review-proven-bugs/reproduce.md) and [reproduce.md](../benchmarks/2026-11-review-real-bugs/reproduce.md).

## 9. Corrections & linked updates

- **Correction (2026-11-25):** [docs/corrections/2026-11-25/README.md](../corrections/2026-11-25/README.md) narrowed November Stage 1 to a recall-only `KEEP` after `gemini-4-neon` blind grading showed kappa 0.26 to 0.46 on extra-finding validity (while confirming kappa 0.98 on bug-match recall).
- **Sister repository:** For dedicated gstack skill evaluations, see the [garrytan/gstack-evals Research Journal](https://github.com/garrytan/gstack-evals/blob/main/docs/research-journal/README.md) ([README overview](https://github.com/garrytan/gstack-evals#research-journal)).

## 10. Next test

Build a verified >=60-PR clean control bank audited by executable fuzzing or human/multi-model adjudication before running, then re-test `/review`'s false-alarm rate on Claude Code and diagnose why Codex + Sol saw only +3.5 pp recall lift.
