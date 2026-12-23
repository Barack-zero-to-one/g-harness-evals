# 2026-11-16: Opus 5.5 held the coding default in third-party harnesses, while Fable 5.2 reversed its Terminal-Bench loss on 107 fresh GitHub issues

- **Date:** 2026-11-16 (spanning the November Fable 5.2 arc through the 2026-11-23 stronger-tests correction and 2026-11-28 QM shootout follow-up)
- **Study folders:** [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md), [2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md), [2026-11-09-fable-5-2-coding](../benchmarks/2026-11-09-fable-5-2-coding/report.md) ([finding](../../findings/2026-11-09-fable-5-2-coding.md)), [2026-11-12-fable-5-2-coding-cc322](../benchmarks/2026-11-12-fable-5-2-coding-cc322/report.md), [2026-11-14-fable-diagnosis](../benchmarks/2026-11-14-fable-diagnosis/report.md), and [2026-11-09-particle-swap](../benchmarks/2026-11-09-particle-swap/report.md)
- **Evaluated models (exact IDs):** `claude-opus-5-5`, `claude-fable-5-2`, `claude-fable-5-1`, `claude-sonnet-5-5`, `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.2-sol`, `gemini-4-carbon`, `gemini-4-hydrogen`, `grok-4.7`, `muse-wonder`, `deepseek-v4.1-flash-1017`, `kimi-k3.1-pro`, `glm-5.3` (Novita fp8 host), `particle-1`
- **Harnesses & versions:** Pi `1.5.0`, Hermes Agent `v2026.9.24` and `v0.23.1`, OpenClaw `2026.10.6`, Claude Code `2.1.312` and `2.1.322`, Codex `0.165.0`, Gemini CLI `0.68.0`, QM `main@77024e79`, Grok Build, Muse Code, DeepSeek Harness
- **Status / verdict:** `KEEP` `claude-opus-5-5` as default coding model (`gpt-6.1-sol` as cheaper alternative in Pi/Hermes); consider `claude-fable-5-2` only on hard repo issues worth >~$26 to $31 per extra solve; withdraw diagnosis-routing rule

## 1. Question

When we hold third-party harnesses fixed across 11 frontier and near-frontier coding models, does any model beat `claude-opus-5-5`, and is there a task slice where `claude-fable-5-2` justifies its 2.4x to 3.5x cost per solve?

## 2. What changed our mind

**Two shifts reshaped our view of Fable 5.2 in one month: first, a cross-date rerun on Claude Code `2.1.322` no longer showed Fable 5.2 measurably below Opus 5.5 on Terminal-Bench (-5.8 pp `[-16.3, +3.8]`, though it did not show the two are close, and the report explicitly cautions the change cannot be credited to the model-recognition fix); second, moving off a saturated benchmark onto 107 fresh GitHub issues revealed a real Fable 5.2 lead (+6.5 pp, widening to +7.9 pp under stronger tests), yet completely disproved our hypothesis about *why* it won.**

- **11-model frontier shootout ([2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md)):** No frontier model beat `claude-opus-5-5` across 52 Terminal-Bench 2.1 tasks (pooled across Hermes, OpenClaw, Pi) or 107 fresh GitHub issues (Pi). `gpt-6.1-sol` stayed within 10 points of Opus (+3.5 pp `[-6.7, +14.1]`) at **0.50x `[0.36, 0.70]`** cost per solve (0.38x in Pi, 0.59x in Hermes). `gemini-4-carbon` trailed Opus by **-31.0 pp `[-42.5, -19.4]`** on Terminal-Bench (hitting time limits on 35% to 54% of tries) yet sat within 10 points on fresh GitHub issues (+1.4 pp `[-5.6, +8.4]`) at 3.33x cost.
- **QM follow-up ([2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md)):** On Opus 5.5, QM `main@77024e79` passed **82.7%** (156 tries) vs 79.3% across Hermes/OpenClaw/Pi (+3.4 pp `[+0.0, +6.8]`, within 10 points, Holm `p = 0.075`), costing **1.40x `[1.13, 1.72]`** Pi's cost per solve.
- **The three-step Fable 5.2 reversal:**
  1. **Run 1 (`2026-11-09`, Claude Code `2.1.312` on 52 TB2.1 tasks):** Fable 5.2 scored 75.0% vs Opus 5.5 88.5% (**-13.5 pp `[-22.1, -5.8]`**) at **3.47x** cost per solve ($2.15 vs $0.62), but Claude Code `2.1.312` did not recognize Fable 5.2 and Opus sat near the ceiling.
  2. **Run 2 (`2026-11-12`, Claude Code `2.1.322` on same 52 TB2.1 tasks):** Claude Code `2.1.322` eliminated `unrecognized_model` logs and 167K compactions (0 across 3 attempts passing 167K tokens), and the gap narrowed to **-5.8 pp `[-16.3, +3.8]`** at **2.95x** cost per solve. **Crucially, the report explicitly states it cannot credit the recognition fix for the changed gap:** Opus fell from 88.5% to 82.7% while Fable 5.2 rose from 75.0% to 76.9%, and Fable 5.2's cross-date shift relative to the Fable 5.1 control was **0.0 pp `[-11.8, +11.8]`**.
  3. **Run 3 (`2026-11-14`, Claude Code `2.1.322` on 107 fresh GitHub issues, 428 trials):** With headroom restored, Fable 5.2 beat Opus 5.5 by **+6.5 pp `[+0.9, +12.6]`** (69.6% vs 63.1%) at **$4.63 vs $1.86/solve (2.49x; $31.34 per extra solve `[$15.92, $150.61]`)**. Regrading with 533 stronger tests on **2026-11-23** widened the lead to **+7.9 pp `[+1.9, +14.0]`** (67.8% vs 59.8%) at **2.42x** cost and **$25.81 per extra solve `[$13.92, $98.82]`**.
  4. **Diagnosis-routing hypothesis disproved:** We predicted Fable 5.2 would gain more on issues that did not name the changed files. Instead, the interaction was **-0.8 pp `[-12.1, +10.7]`** (-3.4 pp under stronger tests). A blind read of 22 divergent issues found zero failed tries in the wrong file; Fable 5.2 wrote more complete fixes once the right place was found. Our provisional routing rule was withdrawn.
- **Upstream-lookup contamination discovery:** In `fable-diagnosis`, Fable 5.2 probed or tried to fetch upstream code in **31/214 tries** and succeeded in 4 (via PyPI and Go module proxy) vs 1/214 for Opus 5.5. Excluding those 5 tries left Fable 5.2's lead intact (+5.7 pp `[+0.5, +11.3]`), but proved benchmark containers must block package registries as well as GitHub.

**Scope of this decision:** Keep `claude-opus-5-5` as the coding default in third-party harnesses, use `gpt-6.1-sol` (or newer Sol/Astra cohorts where benchmarked) when cost per solve dominates, reserve `claude-fable-5-2` for hard real-repository issues where an extra solve is worth >~$26 to $31, and never route by whether an issue names file paths.

## 3. Observed behavior vs hypothesis

Three behavioral surprises emerged across these runs:

- **Cross-date run variance vs harness recognition:** Upgrading Claude Code from `2.1.312` to `2.1.322` fixed `unrecognized_model` logging and prevented 167K compaction on 3 long Fable 5.2 attempts, and the Fable 5.2 vs Opus 5.5 gap moved from -13.5 pp to -5.8 pp across the two dates. Because Opus dropped 5.8 pp (88.5% to 82.7%) and Fable 5.2 moved 0.0 pp `[-11.8, +11.8]` against the Fable 5.1 control, the report concludes that the recognition fix cannot be credited as the cause of the smaller gap.
- **Benchmarks can hide real model edges:** Opus 5.5's 88% ceiling on Terminal-Bench left Fable 5.2 no room to prove an upside, whereas harder fresh GitHub issues separated them cleanly (+6.5 to +7.9 pp), especially in Python (+20.0 pp, ~$10 per extra solve) while Go leaned slightly toward Opus (-7.1 pp).
- **Models hunt for upstream answers through registries:** Even with GitHub blocked, Fable 5.2 pulled newer package releases from PyPI and the Go module proxy in 4 tries to inspect fixed files, underscoring why egress rules must block registries too.

## 4. Model effect vs harness effect

- **Model effect:** Holding third-party harnesses fixed cleanly separated model economics and reliability: `gpt-6.1-sol` matched Opus within 10 pp at half the cost, `particle-1` trailed Opus (-20.3 pp) and Sol (-23.3 pp) on codegen (`2026-11-09-particle-swap`), `gemini-4-carbon` timed out heavily on Terminal-Bench, and `claude-fable-5-2` solved more hard GitHub issues at ~2.4x to 2.5x Opus's cost.
- **Harness and date-to-date effect:** Claude Code `2.1.322` removed `unrecognized_model` warnings and premature 167K compactions on Fable 5.2, though cross-date score movement (-13.5 pp to -5.8 pp vs Opus, driven largely by Opus dropping from 88.5% to 82.7%, and 0.0 pp `[-11.8, +11.8]` vs Fable 5.1) remained an uncredited cross-date shift rather than a proven causal harness lift. Separately, OpenRouter rate limits (18% to 32% HTTP 429s) prevented `gemini-4-carbon` from completing QM's pilot.

## 5. Conditions & sample size

- **`2026-11-16-frontier-shootout`:** 11 models vs Opus 5.5 on 52 TB2.1 tasks (3 attempts each across Hermes, OpenClaw, Pi + vendor harnesses) and 107 fresh SWE-rebench July 2026 GitHub issues (2 attempts each in Pi).
- **`2026-11-21-qm-shootout-followup`:** QM `main@77024e79` on 52 TB2.1 tasks (156 tries Opus 5.5, 156 tries GPT-6.2 Sol; Carbon left out after pilot 429 stops).
- **`2026-11-09` & `2026-11-12-fable-5-2-coding`:** 312 trials each (52 TB2.1 tasks x 3 models x 2 attempts) in Claude Code `2.1.312` vs `2.1.322`.
- **`2026-11-14-fable-diagnosis`:** 428 trials (107 fresh GitHub issues across Go, Java, Python, Rust, TypeScript x 2 models x 2 attempts) in Claude Code `2.1.322`.
- **Grading:** Deterministic repository test suites (plus 533 stronger tests in the 2026-11-23 regrade); zero model judges on primary endpoints.

## 6. Limitations

- **Training-cutoff uncertainty:** The 107 GitHub issues are from July 2026; neither model's cutoff is published, so cutoff overlap could affect both models.
- **Registry egress gap in `fable-diagnosis`:** Egress logs were not kept per trial, so upstream fetches were audited from transcripts (5 confirmed fetches; sensitivity line without them preserved the +5.7 pp lead).
- **Power on subgroups:** The 5 per-language slices in `fable-diagnosis` (17 to 25 tasks each) and the diagnosis interaction (minimum detectable interaction 16.1 pp) were descriptive or wide-interval checks.

## 7. Counterexamples & nulls

- **Fable 5.2 vs Fable 5.1 null:** Neither TB2.1 run proved Fable 5.2 beat Fable 5.1 (+2.0 pp `[-10.8, +14.7]` in `2.1.312`; +3.8 pp `[-9.6, +17.3]` in `2.1.322`).
- **Go slice reversal in `fable-diagnosis`:** Unlike Python (+20.0 pp), Fable 5.2 solved slightly fewer Go issues than Opus 5.5 (-7.1 pp `[-14.3, +0.0]`, 21 tasks) at 3.08x cost.
- **Near-frontier shootout nulls:** DeepSeek V4.1 Flash 1017 (-10.7 pp at 0.18x cost; first published as -6.9 pp at 0.17x, [corrected 2026-12-23](../corrections/2026-12-23-answer-keys/README.md)), Kimi K3.1 Pro (-3.2 pp at 0.76x), Claude Sonnet 5.5 (-1.6 pp at 0.36x), and Gemini 4 Hydrogen (-4.5 pp at 1.08x) all read "can't tell" pooled against Opus 5.5.

## 8. Pinned evidence & reproduction

- **Frozen commits:** `ce73fe61` (`2026-11-16-frontier-shootout`), `12d1ed19` (`2026-11-21-qm-shootout-followup`), `2e7c9902` (`2026-11-09-fable-5-2-coding`), `5cb4b91e` (`2026-11-12-fable-5-2-coding-cc322`), `bb4240ba` (`2026-11-14-fable-diagnosis`), `d943fa80` (`2026-11-09-particle-swap`).
- **(a) Reproducing the analysis from archived results (offline, keyless, $0):**
  ```sh
  bun run verify --run 2026-11-16-frontier-shootout
  bun run verify --run 2026-11-21-qm-shootout-followup
  bun run verify --run 2026-11-14-fable-diagnosis
  bun test ./tests/corrections-2026-11-23.test.ts
  ```
  Rebuilds all shootout, QM follow-up, Fable diagnosis, and stronger-test correction numbers deterministically from committed trial receipts with zero API keys.
- **(b) Rerunning the underlying model experiments (paid API, live execution):**
  Requires live provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY`, `OPENROUTER_API_KEY`, `PARTICLE_API_KEY`), Harbor Docker containers with strict registry egress blocking, and metered API calls. Follow each folder's `reproduce.md` and `PREREGISTRATION.md`.

## 9. Corrections & linked updates

- **Stronger-tests regrade (2026-11-23):** [docs/corrections/2026-11-23/README.md](../corrections/2026-11-23/README.md) re-ran 533 stronger tests on the replayed final patches of `2026-11-14-fable-diagnosis`, widening Fable 5.2's lead from +6.5 pp ($31.34/extra solve) to +7.9 pp ($25.81/extra solve) while keeping the diagnosis prediction disproved.
- **Time-limit scoring (2026-12-22):** [docs/corrections/2026-12-22/README.md](../corrections/2026-12-22/README.md) scored tries that ran out of time as fails in both Fable Terminal-Bench runs and in `2026-11-09-particle-swap`, as their plans say. Run 1 moved from -10.6 to -13.5 pp, run 2 from -1.9 to -5.8 pp, and particle-1's gaps from -17.7 and -19.7 to -20.3 and -23.3 pp. No call changed, but run 2 no longer supports "statistically close". The figures above are the corrected ones.
- **Later single-model scoreboards:** See [2026-12-08: Gemini 4 Neon](2026-12-08-gemini-neon-scoreboard.md) and [2026-12-12/13: GPT-6.3 Astra](2026-12-13-openclaw-2026-12-10-astra.md) for newer model generations that superseded Gemini 4 Carbon and GPT-6 Astra.

## 10. Next test

Run a fresh multi-model shootout on post-cutoff sealed repository issues with full package-registry egress blocking, pairing newer flagship models (`gpt-6.3-astra`, `gemini-4-neon`, `claude-opus-5-5`, `claude-fable-5-2`) inside the same pinned harness.
