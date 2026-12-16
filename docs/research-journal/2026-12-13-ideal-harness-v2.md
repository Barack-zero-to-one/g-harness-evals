# 2026-12-13: Adding notes, review, and folding onto Pi 1.5.0 cost 51% more per solve on Opus without lifting solves

- **Date:** 2026-12-13
- **Study folder:** [docs/benchmarks/2026-12-ideal-harness-v2/report.md](../benchmarks/2026-12-ideal-harness-v2/report.md)
- **Evaluated models (exact IDs):** `anthropic:claude-opus-5-5` and `google:gemini-4-neon` (stop-gate observer used `anthropic:claude-opus-5-5` on both sets of runs: same-family on Opus and cross-family on Neon, per `prereg-harbor.json` and `report.md:98,161`)
- **Harness & version:** Pi `1.5.0` (plain vs `stop-gate` vs `mem-review` vs `ideal-full` combining notes, review, folding, and stop-gate)
- **Status / verdict:** `KEEP` plain Pi `1.5.0` on both Opus 5.5 and Gemini 4 Neon

## 1. Question

Does stacking our best individual harness layers (working notes, self-review, deterministic context folding, and a stop-gate) onto plain Pi `1.5.0` raise coding solve rate or justify its extra token spend on `claude-opus-5-5` and `gemini-4-neon`?

## 2. What changed our mind

**More harness layers did not buy more solves on frontier coding tasks, and they made Opus 5.5 markedly more expensive per solve.** Across 288 counted trials on 18 Terminal-Bench 2.1 development tasks:

- **On `claude-opus-5-5`:** `opus-ideal-full` (adding notes, review, and folding onto `stop-gate`) solved **25/36 (69.4%)** vs `opus-stop-gate` **26/36 (72.2%)** (-2.8 pp `[-13.9, +8.3]`) while costing **1.51x `[1.21x, 1.91x]`** per solved task (Holm `p = 0.0020`). Neither `mem-review` nor `ideal-full` beat plain Pi `1.5.0` (22/36, 61.1%) after multiplicity adjustment.
- **On `gemini-4-neon`:** `ideal-full`'s apparent +11.1 pp lift over plain Pi shrank to **+3.1 pp `[-12.5, +21.9]`** on 16 tasks once provider safety-blocked pairs were excluded.
- **Verdict:** `KEEP` plain Pi `1.5.0` on both models.

**Important follow-up reversal:** The one promising descriptive signal in this 18-task study was `opus-stop-gate` alone (26/36 vs plain 22/36, +11.1 pp). When tested at full 52-task scale in [2026-12-14: opus-stop-gate-52](2026-12-14-opus-stop-gate-52.md) with a cross-family observer, that signal reversed.

**Scope of this decision:** Reject bundling notes, review, folding, and stop-gate into a default "ideal harness" stack on Pi `1.5.0` for single-session Terminal-Bench 2.1 coding tasks. Individual techniques like [context folding under a 64K cap](2026-12-04-context-folding.md) or [notes on returning multi-session projects](2026-12-06-owner-identity-and-return-memory.md) remain supported in the specific regimes where they were proven.

## 3. Observed behavior vs hypothesis

We expected combining four individually motivated harness layers to compound small gains into a clear solve-rate win over plain Pi `1.5.0`.

Instead, layering added prompt overhead, extra reflection turns, and extra observer calls on tasks that frontier models already finish in a single coherent coding session. On Opus 5.5, the extra layers burned 51% more cost per solve than `stop-gate` alone with slightly fewer solves (25/36 vs 26/36). On Neon, most of the apparent raw gain came from asymmetric provider safety blocks rather than genuine coding improvements.

## 4. Model effect vs harness effect

- **Harness effect:** Stacking multiple prompt and extension layers inside Pi `1.5.0` consistently inflated cost per solve without delivering reliable solve-rate lift on single-session coding tasks.
- **Model effect:** Provider safety blocks disproportionately affected `gemini-4-neon` slices, creating an illusory +11.1 pp headline difference that collapsed to +3.1 pp once blocked pairs were removed. Meanwhile, Opus 5.5's baseline strength left limited room for prompt scaffolding to add value.

## 5. Conditions & sample size

- **Task set:** 18 public Terminal-Bench 2.1 development tasks chosen for headroom, 2 attempts per task per setup.
- **Sample size:** **288 counted trials** (18 tasks x 4 setups x 2 models x 2 attempts).
- **Models & harness:** `anthropic:claude-opus-5-5` and `google:gemini-4-neon` in Pi `1.5.0`. Note that `opus-stop-gate` in this run used same-family `anthropic:claude-opus-5-5` as its stop-gate observer ([prereg-harbor.json](../benchmarks/2026-12-ideal-harness-v2/prereg-harbor.json)).
- **Grading:** Deterministic Docker pytest verifiers; zero model-judge calls.

## 6. Limitations

- **Small task count (18 tasks):** Wide confidence intervals (+/-12 to 20 pp) meant only large effects could be confirmed and descriptive slices were vulnerable to run-to-run variance.
- **Single-session coding tasks:** Working notes and memory layers are built to pay off across sessions or tight context limits, not on short single-session containers with ample context.
- **Safety-block imbalance on Neon:** Provider safety stops reduced the clean paired sample on Neon from 18 tasks to 16 tasks.

## 7. Counterexamples & nulls

- **Descriptive Opus `stop-gate` hint (later overturned):** `opus-stop-gate` solved 26/36 (72.2%) vs plain Pi 22/36 (61.1%), a +11.1 pp `[-2.8, +27.8]` descriptive hint (`report.md:60`) that motivated the 52-task follow-up, where plain Pi jumped to 27/36 on the exact same 18 tasks and the cross-family stop-gate fell to 19/36.
- **Neon unblocked null:** After excluding safety-blocked pairs on Neon, `ideal-full` vs plain Pi was +3.1 pp `[-12.5, +21.9]`, indistinguishable from zero.

## 8. Pinned evidence & reproduction

- **Frozen study plan & execution commit:** `b34c4f885cd7` ([PREREGISTRATION.md](../benchmarks/2026-12-ideal-harness-v2/PREREGISTRATION.md), [report.md](../benchmarks/2026-12-ideal-harness-v2/report.md), PR #74, frozen evidence `7f1175e3`).
- **(a) Reproducing the analysis from archived results (offline, keyless, $0):**
  ```sh
  bun run verify --run 2026-12-ideal-harness-v2
  ```
  Rebuilds all published analysis tables deterministically from committed trial receipts with zero API keys. Does not re-run model inference.
- **(b) Rerunning the underlying model experiment (paid API, live execution):**
  Requires live `ANTHROPIC_API_KEY` and `GEMINI_API_KEY` credentials, Harbor Docker execution, and metered API calls. Follow the pinned setup in [reproduce.md](../benchmarks/2026-12-ideal-harness-v2/reproduce.md) and [prereg-harbor.json](../benchmarks/2026-12-ideal-harness-v2/prereg-harbor.json).

## 9. Corrections & linked updates

- **Follow-up reversal (2026-12-14):** [2026-12-14: opus-stop-gate-52](2026-12-14-opus-stop-gate-52.md) tested the isolated stop-gate hypothesis on 52 tasks with a cross-family `gemini-4-neon` observer and kept plain Pi `1.5.0`.
- **Clarification on observer pin (2026-12-16):** [docs/corrections/2026-12-16-opus-stop-gate-52/README.md](../corrections/2026-12-16-opus-stop-gate-52/README.md) highlights that `ideal-harness-v2` used same-family `claude-opus-5-5` as the Opus stop-gate observer.

## 10. Next test

Test individual harness mechanisms only in the concrete failure regimes where they match the bottleneck (for example, deterministic test-backed checks on multi-hour tasks or memory layers on multi-session projects), never as bundled multi-layer stacks on short single-session coding benchmarks.
