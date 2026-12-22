# 2026-11-07: With the model held fixed, plain harnesses separated far more on cost per solve (up to 2.2x) than on pass rate

- **Date:** 2026-11-07 (synthesizing the November frontier-harness, matrix, and token-waterfall baseline studies plus 2026-11-09 and 2026-11-10 corrections)
- **Study folders:** [2026-11-07-frontier-harness](../benchmarks/2026-11-07-frontier-harness/report.md), [2026-11-04-matrix-mu](../benchmarks/2026-11-04-matrix-mu/report.md), [2026-11-01-waterfall-frontier](../benchmarks/2026-11-01-waterfall-frontier/report.md), and [findings/harness-cost/README.md](../../findings/harness-cost/README.md)
- **Evaluated models (exact IDs):** `anthropic:claude-opus-5-5`, `openai:gpt-6.1-sol`
- **Harnesses & versions:** Claude Code `2.1.312`, Codex `0.165.0`, Hermes Agent `v2026.9.24`, OpenClaw `2026.10.6`, Pi `1.5.0`, QM `main@b6786d67` (on matrix and waterfall)
- **Status / verdict:** 5 of 6 third-party coding setups cleared a 15-point non-inferiority bar against the model maker's harness; cost per solve (driven heavily by prompt-cache writes) was the main differentiator

## 1. Question

When we hold the frontier model (`claude-opus-5-5` or `gpt-6.1-sol`) and task set completely fixed, how much does switching among plain agent harnesses change solve rate versus cost per solved task?

## 2. What changed our mind

**Third-party coding harnesses largely matched the model vendors' own CLIs on pass rate, while costing up to 2.18x more per solve because of prompt-cache write patterns and context overhead.**

- **Coding tasks ([2026-11-07-frontier-harness](../benchmarks/2026-11-07-frontier-harness/report.md), 52 Terminal-Bench 2.1 tasks):** **5 of 6** third-party setups cleared the 15-point non-inferiority margin against the vendor's harness (Claude Code on Opus 5.5, Codex on GPT-6.1 Sol). OpenClaw `2026.10.6` on Opus was inconclusive against Claude Code (-11.5 pp `[-21.2, -2.9]`, Holm `p = 0.072`; published as behind until the 2026-12-22 correction). On the 51 tasks shared with Pi `1.5.0`, corrected paired cost-per-solve ratios reached **1.42x `[1.03x, 1.98x]`** for Hermes Agent on Opus and **2.18x `[1.79x, 2.68x]`** for OpenClaw on Sol.
- **Multi-user tasks ([2026-11-04-matrix-mu](../benchmarks/2026-11-04-matrix-mu/report.md), 560 trials, 20 tasks):** **0 of 6** primary pairs separated on pass rate (every Holm `p = 1.0`; 14 of 20 tasks scored identically across every harness). Yet OpenClaw on Opus cost roughly **2x** per solve (**$0.40 `[$0.30, $0.53]`** corrected vs **$0.18 to $0.23** for the other Opus harnesses).
- **Where the money went ([2026-11-01-waterfall-frontier](../benchmarks/2026-11-01-waterfall-frontier/report.md), 280 trials):** Token-billing decomposition attributed roughly **81%** of OpenClaw's per-trial cost gap against Claude Code on Opus to **cache writes on repeated context** rather than larger outputs.

**Scope of this decision:** Do not choose a plain harness on pass-rate hype alone; compare paired cost per solve with the model fixed, and inspect prompt-cache stability first when a harness burns more money per solve. These November baseline numbers apply to `claude-opus-5-5` and `gpt-6.1-sol` at these pinned versions (later models like `gemini-4-neon` and `gpt-6.3-astra` have their own dedicated scoreboards).

## 3. Observed behavior vs hypothesis

Before running paired fixed-model baselines, it was common to assume each model vendor's native CLI held a large hidden pass-rate advantage over third-party harnesses.

Paired experiments showed a much subtler split: on `claude-opus-5-5` and `gpt-6.1-sol`, plain Pi `1.5.0` and Hermes Agent stayed within 15 points of Claude Code and Codex, while billing mechanics (prompt-cache invalidation, large static prefixes, and extra retries) drove 1.5x to 2.2x spreads in dollars per solve. Audits after publication also uncovered four measurement bugs in our early rig (documented below under Corrections) that lowered Sol costs by 10% to 23% without changing any headline ranking.

## 4. Model effect vs harness effect

- **Harness effect:** On the exact same model and tasks, cache-write behavior and loop structure created ~2x cost-per-solve gaps (OpenClaw vs Pi/Claude Code/Codex) while leaving pass rates statistically close across most harnesses.
- **Model effect:** GPT-6.1 Sol harnesses systematically refused the `approval-relay` task family because of a contradiction with our preamble rule 2, whereas Opus 5.5 did not (a model-level rule-conflict sensitivity revealed in the 2026-11-09 audit).

## 5. Conditions & sample size

- **`2026-11-07-frontier-harness`:** 52 public Terminal-Bench 2.1 development tasks across Claude Code `2.1.312`, Codex `0.165.0`, Hermes Agent `v2026.9.24`, OpenClaw `2026.10.6`, and Pi `1.5.0` on `claude-opus-5-5` and `gpt-6.1-sol`.
- **`2026-11-04-matrix-mu`:** 560 trials across 20 public v0.3 multi-user dev tasks (7 setups, 4 repetitions; QM `main@b6786d67` included on Opus).
- **`2026-11-01-waterfall-frontier`:** 280 trials across the same 20 tasks (7 setups, 2 repetitions) decomposing spend by billing class and request section.
- **Grading:** Deterministic task verifiers and proxy billing logs; zero model judges.

## 6. Limitations

- **Ceiling on v0.3 multi-user tasks:** 14 of 20 tasks in `matrix-mu` scored identically in every setup, leaving little room to separate pass rates (minimum detectable difference 7.7 to 14.2 pp).
- **Mixed thinking settings in `matrix-mu`:** The 2026-11-09 audit disclosed that `matrix-mu` mixed three thinking configurations and included rig startup time in wall-clock duration.
- **Pi's missing task in `frontier-harness`:** Pi made 0 requests on `pytorch-model-recovery` across all 7 runs (excluded per plan; scoring it as fails moves Pi from 79.4% to 77.9% on Opus and 80.4% to 78.8% on Sol without changing any within-15 call).

## 7. Counterexamples & nulls

- **OpenClaw on Opus is unsettled on coding:** Unlike the other 5 third-party pairings, OpenClaw `2026.10.6` did not clear the 15-point margin against Claude Code on Opus 5.5, and it was not shown to be behind either.
- **Later model exception (`gpt-6.3-astra`):** One month later, [2026-12-12: GPT-6.3 Astra scoreboard](2026-12-12-gpt-6.3-astra-scoreboard.md) showed that vendor-harness pass-rate parity is *not* universal: on `gpt-6.3-astra`, silent HTTP 200 refusals and Pi timeouts opened 10.9 to 14.7 pp pass-rate gaps behind Codex.

## 8. Pinned evidence & reproduction

- **Frozen commits:** `d943fa80` (`2026-11-07-frontier-harness`), `22e20764` (`2026-11-04-matrix-mu`), `c154fe0b` (`2026-11-01-waterfall-frontier`).
- **(a) Reproducing the analysis from archived results (offline, keyless, $0):**
  ```sh
  bun run verify --run 2026-11-07-frontier-harness
  bun test ./tests/corrections-2026-11-09.test.ts ./tests/corrections-2026-11-10.test.ts
  bun scripts/scoreboard/build.ts --check
  ```
  Rebuilds the published metrics, both November corrections, and the generated rankings tables deterministically from committed receipts with zero API keys.
- **(b) Rerunning the underlying model experiments (paid API, live execution):**
  Requires live `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` credentials, Harbor Docker containers, and metered API calls. Follow each folder's `reproduce.md` and `PREREGISTRATION.md`.

## 9. Corrections & linked updates

- **Correction (2026-11-09):** [docs/corrections/2026-11-09/README.md](../corrections/2026-11-09/README.md) documented four rig/accounting defects (moving Opus counts +0 to +7 and Sol costs -10% to -23%, plus the approval-relay preamble contradiction) without changing any verdict or rank.
- **Correction (2026-11-10):** [docs/corrections/2026-11-10/README.md](../corrections/2026-11-10/README.md) quantified the 15-second Harbor egress cut (39 Hermes Sol requests, 1.78% of spend) and Pi's 0-request task sensitivity.
- **Correction (2026-12-22):** [docs/corrections/2026-12-22/README.md](../corrections/2026-12-22/README.md) scored five Opus trials that ran out of time as fails, as the plan says. OpenClaw on Opus moved from behind to inconclusive, and Pi on Opus no longer shares first place with Claude Code under the [rankings'](../rankings.md) pass-rate guard. The figures above are the corrected ones.
- **Topic summary:** [findings/harness-cost/README.md](../../findings/harness-cost/README.md).

## 10. Next test

Keep updating single-model fixed-harness scoreboards whenever a major model or harness version ships (as done for [Gemini 4 Neon](2026-12-08-gemini-neon-scoreboard.md) and [GPT-6.3 Astra / OpenClaw 2026.12.10](2026-12-13-openclaw-2026-12-10-astra.md)), tracking cache-hit share and silent refusals by default.
