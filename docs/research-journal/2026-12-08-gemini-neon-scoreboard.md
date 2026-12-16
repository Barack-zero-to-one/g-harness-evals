# 2026-12-08: On Gemini 4 Neon, Pi 1.5.0 cut cost per solve 21% below Gemini CLI at comparable pass rate

- **Date:** 2026-12-08
- **Study folder:** [docs/benchmarks/2026-12-gemini-neon-scoreboard/report.md](../benchmarks/2026-12-gemini-neon-scoreboard/report.md)
- **Evaluated model (exact ID):** `google:gemini-4-neon` (Gemini CLI also used `gemini-3-flash-preview` for shipped internal housekeeping)
- **Harnesses & versions:** Pi `1.5.0`, Gemini CLI `0.68.0`, Hermes Agent `v0.23.1`, OpenClaw `2026.10.6`
- **Status / verdict:** Pi `1.5.0` cut paired cost per solve to 0.79x `[0.71x, 0.89x]` of Gemini CLI ($1.16 vs $1.46/solve) at comparable pass rate (74.0% vs 76.9%; see [docs/rankings.md](../rankings.md) for the generated ranking table)

## 1. Question

When `google:gemini-4-neon` is held fixed across 52 Terminal-Bench 2.1 development tasks, does Google's own harness (Gemini CLI `0.68.0`) beat third-party harnesses (Pi, Hermes Agent, and OpenClaw) on pass rate or cost per solved task?

## 2. What changed our mind

**Google's first-party CLI was not the most cost-effective way to run Gemini 4 Neon: plain Pi `1.5.0` delivered statistically indistinguishable pass rate at 21% lower cost per solved task.** Across 416 scheduled trials (52 tasks x 2 attempts x 4 plain harnesses):

- **Pi `1.5.0`:** **74.0% `[63.5%, 84.6%]`** (103 scored tries) at **$1.16/solve**, **0.79x `[0.71x, 0.89x]`** of Gemini CLI's cost per solve.
- **Gemini CLI `0.68.0`:** **76.9% `[65.4%, 87.5%]`** (101 scored tries, 2 cap stops) at **$1.46/solve**.
- **Hermes Agent `v0.23.1`:** **73.1%** at **$1.31/solve**.
- **OpenClaw `2026.10.6`:** **70.2%** at **$1.62/solve**.

**Scope of this decision:** Default to Pi `1.5.0` when running `gemini-4-neon` on coding tasks if cost per solve matters; Gemini CLI `0.68.0` remains competitive on raw pass rate (+2.9 pp point estimate, overlapping intervals) at 26% higher unit cost. Note that QM did not run in this cohort.

## 3. Observed behavior vs hypothesis

We tested whether Gemini CLI's tight native integration with Google's API (prompt conventions, built-in tools, and shipped `gemini-3-flash-preview` housekeeping) would outperform general-purpose harnesses on `gemini-4-neon`.

Instead, all four harnesses clustered within a 6.7 percentage-point band (70.2% to 76.9%) with heavily overlapping confidence intervals, while cost per solve spread widely from **$1.16** (Pi) to **$1.62** (OpenClaw). In addition, **39 of 416 trials (9.4%)** carried provider safety markers across the cohort, capping achievable pass rates on biology and cryptanalysis tasks across every harness.

## 4. Model effect vs harness effect

- **Harness effect (cost dominates):** Holding `gemini-4-neon` fixed, switching from OpenClaw `2026.10.6` ($1.62/solve) or Gemini CLI `0.68.0` ($1.46/solve) to Pi `1.5.0` ($1.16/solve) cut cost per solve by 21% to 28% with no measurable pass-rate loss.
- **Model effect (safety ceiling):** The 39/416 safety-marked trials reflect Google's model-level content filter rather than a single harness bug, setting a shared ceiling across harnesses.

## 5. Conditions & sample size

- **Task set:** 52 public Terminal-Bench 2.1 development tasks, 2 attempts per task per harness.
- **Sample size:** **416 scheduled trials** (103 scored on Pi, 101 scored on Gemini CLI with 2 cap stops; full per-harness counts in report).
- **Model & harnesses:** `google:gemini-4-neon` across plain installs of Pi `1.5.0`, Gemini CLI `0.68.0`, Hermes Agent `v0.23.1`, and OpenClaw `2026.10.6` (Amendment 1 `334e5ff70b43` applied before counted launch).
- **Grading:** Deterministic Docker task verifiers; zero model-judge calls.

## 6. Limitations

- **Two attempts per task:** With 2 attempts per task (104 trials per harness), small pass-rate differences (under roughly 8 to 10 pp) cannot be separated reliably.
- **Older OpenClaw version:** OpenClaw ran at `2026.10.6` rather than the later `2026.12.10` release that fixed container memory bugs on Astra.
- **No QM row:** QM was not included in this December 8 Neon scoreboard.

## 7. Counterexamples & nulls

- **Pass-rate null across all four harnesses:** Gemini CLI had the 76.9% pass-rate point estimate vs Pi's 74.0%, but intervals overlapped widely and Pi cleared the pass-rate non-inferiority guard at 0.79x `[0.71x, 0.89x]` Gemini CLI's cost per solve (see [docs/rankings.md](../rankings.md) for the generated table).
- **Cap stops on Gemini CLI:** Gemini CLI recorded 2 cap stops (101 scored tries vs 103 on Pi), reflecting its higher per-trial token burn on long trajectories.

## 8. Pinned evidence & reproduction

- **Frozen study plan & execution commit:** `d2f89a266a8b` + Amendment 1 `334e5ff70b43` ([PREREGISTRATION.md](../benchmarks/2026-12-gemini-neon-scoreboard/PREREGISTRATION.md), [report.md](../benchmarks/2026-12-gemini-neon-scoreboard/report.md), PR #47, frozen evidence `54ca69bc`).
- **(a) Reproducing the analysis from archived results (offline, keyless, $0):**
  ```sh
  bun run verify --run 2026-12-gemini-neon-scoreboard
  bun scripts/scoreboard/build.ts --check
  ```
  Rebuilds all published metrics and verifies the Neon scoreboard table offline from committed trial receipts with zero API keys.
- **(b) Rerunning the underlying model experiment (paid API, live execution):**
  Requires live `GEMINI_API_KEY` credentials, Harbor Docker execution, and metered API calls on `google:gemini-4-neon`. See [reproduce.md](../benchmarks/2026-12-gemini-neon-scoreboard/reproduce.md) and [PREREGISTRATION.md](../benchmarks/2026-12-gemini-neon-scoreboard/PREREGISTRATION.md).

## 9. Corrections & linked updates

- **Generated rankings:** Feeds the `Gemini 4 Neon` table in [docs/rankings.md](../rankings.md) and the interactive scoreboard.
- **Follow-up on Pi + Neon layers:** [2026-12-13: Ideal Harness v2](2026-12-13-ideal-harness-v2.md) later confirmed keeping plain Pi `1.5.0` on Neon over stacked layers. No post-publication errata recorded as of 2026-12-16.

## 10. Next test

Add current QM and OpenClaw `2026.12.10` alongside Pi `1.5.0` on `gemini-4-neon` (preferably on fresh non-development tasks) to see whether Pi keeps its 21% cost advantage against updated harnesses.
