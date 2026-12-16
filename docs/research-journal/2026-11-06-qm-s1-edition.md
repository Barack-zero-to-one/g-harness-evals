# 2026-11-06: Grader bugs hid a null on QM's gstack edition, while forcing skills cost 27 points and easy prompt cuts broke hard memory tasks

- **Date:** 2026-11-06 (including the 2026-11-29 QM grader correction and the 2026-11-06 prompt-cut reversal)
- **Study folders:** [2026-11-06-qm-s1-edition](../benchmarks/2026-11-06-qm-s1-edition/report.md) (and [correction/README.md](../benchmarks/2026-11-06-qm-s1-edition/correction/README.md)), [2026-11-01-prompt-archaeology](../benchmarks/2026-11-01-prompt-archaeology/report.md), [2026-11-06-prompt-archaeology-joint](../benchmarks/2026-11-06-prompt-archaeology-joint/report.md), and [findings/prompt-cuts/README.md](../../findings/prompt-cuts/README.md)
- **Evaluated models (exact IDs):** `anthropic:claude-opus-5-5`, `openai:gpt-6.1-sol`
- **Harnesses & versions:** QM `90e4ced7` with gstack `6cf00aee` (`qm-s1-edition`); Claude Code `2.1.312`, Codex `0.165.0`, OpenClaw `2026.10.6`, Hermes Agent `v2026.9.24` (`prompt-archaeology`)
- **Status / verdict:** `FIX-METHOD` / `FIX-SKILL` on `qm-s1-edition` (initial `CUT-CANDIDATE` withdrawn 2026-11-29); `KEEP` Claude Code's `memory-skills` + `tool-descriptions` prompt layers on hard memory tasks

## 1. Question

Two related prompt-engineering questions landed side by side: (1) does adding gstack's QM-native edition (`gstack-review`) help QM catch review bugs, and (2) can you safely strip built-in harness prompt layers that looked free on easy tasks?

## 2. What changed our mind

**Both studies delivered sharp methodological lessons: first, an apparent loss on QM's gstack edition turned out to be a grader defect (while forcing the skill genuinely hurt Opus by 26.9 points); second, a prompt cut that looked like free money on easy tasks crashed Claude Code from 60.4% to 0.0% on harder memory tasks.**

- **QM gstack edition ([2026-11-06-qm-s1-edition](../benchmarks/2026-11-06-qm-s1-edition/report.md), 1,728 trials + 48 forced trials, corrected 2026-11-29):**
  - *Initial reading:* edition minus plain was **-0.2 pp `[-5.4, +4.6]`** (`p = 0.97`), with GPT-6.1 Sol at **-6.3 pp**, producing an initial `CUT` / `CUT-CANDIDATE` call.
  - *2026-11-29 correction:* The review grader had mistakenly counted decoy files cited merely as background context as false-positive flags. Re-grading under Rules A+B moved pooled edition minus plain to **+2.7 pp `[-0.8, +6.1]`** (`p = 0.17`) and moved Sol from **-6.3 pp to +2.3 pp** (Opus +5.8 to +3.0 pp). `CUT-CANDIDATE` was withdrawn to `FIX-METHOD` (eval) + `FIX-SKILL`, though the edition still did not prove a `KEEP` gain.
  - *Two findings survived unchanged:* Opus 5.5 opened the review skill in **0 of 432** unforced trials (vs 432/432 on Sol), and **forcing the skill into every turn hurt Opus by -26.9 pp** (corrected from -31.0 pp).
- **Prompt cuts reversal ([2026-11-01-prompt-archaeology](../benchmarks/2026-11-01-prompt-archaeology/report.md) -> [2026-11-06-prompt-archaeology-joint](../benchmarks/2026-11-06-prompt-archaeology-joint/report.md)):**
  - *Easy v0.3 tasks (1,640 trials):* Removing Claude Code's `memory-skills` text (8.4 KB/req) saved **$0.033/trial (19%)** with pass +7.5 pp `[-5.0, +22.5]`, and removing `tool-descriptions` advice (14.1 KB/req) saved **$0.013/trial (8%)** with pass +2.5 pp.
  - *Harder v0.4 memory tasks (144 main trials):* Cutting those two layers together (or removing the whole removable prompt) dropped Claude Code's pass rate from **60.4% (29/48) to 0.0% (0/48)** (**-60.4 pp `[-79.2, -39.6]`**, Holm `p = 0.008`, verdict `KEEP`).

**Scope of this decision:** Never force a review skill onto every turn on Opus 5.5, never cut a harness prompt layer based solely on saturated easy-task benchmarks, and audit false-flag regex graders whenever a skill makes an agent cite more surrounding files as context.

## 3. Observed behavior vs hypothesis

- **Why `qm-s1-edition` looked harmful on Sol before correction:** Sol actually opened `gstack-review` (432/432 trials) and wrote thorough explanations citing nearby files as context; the strict grader penalized those context citations as false bug flags, creating an artificial -6.3 pp penalty that flipped to +2.3 pp once context mentions were separated from defect claims.
- **Why cutting Claude Code's prompt collapsed pass rate to 0%:** On harder v0.4 memory tasks, the full prompt caused Claude Code to write auto-memory files in **37 of 48 trials**, and **every single one of its 29 passes** relied on those files. The cut setups wrote **0 auto-memory files in 96 trials** and passed **0 of 96**. However, that same auto-memory caused cross-member leaks in **8 of 48** full trials.

## 4. Model effect vs harness effect

- **Model effect (skill opening):** Inside identical QM `90e4ced7` runs, GPT-6.1 Sol opened the available `gstack-review` skill in 432/432 trials whereas Claude Opus 5.5 opened it in 0/432 trials, yet forcing it onto Opus degraded Opus by -26.9 pp.
- **Harness effect (built-in auto-memory trigger):** Claude Code's `memory-skills` and `tool-descriptions` prompt text is what actually activates its auto-memory feature on multi-turn tasks; stripping it disabled the feature completely (0/96 files written).

## 5. Conditions & sample size

- **`2026-11-06-qm-s1-edition`:** 1,728 counted trials on 24 invented single-defect review tasks (18 tries each) + 48 forced-skill trials; QM `90e4ced7` + gstack `6cf00aee`; Opus 5.5 and GPT-6.1 Sol.
- **`2026-11-01-prompt-archaeology`:** 1,640 trials on 20 public v0.3 dev tasks across Claude Code `2.1.312`, OpenClaw `2026.10.6`, Hermes `v2026.9.24` (Opus 5.5) and Codex `0.165.0` (GPT-6.1 Sol).
- **`2026-11-06-prompt-archaeology-joint`:** 132 probe trials + 144 main trials on harder v0.4 multi-user dev tasks; OpenClaw and Codex dropped at the probe floor (0/12 full passes).

## 6. Limitations

- **Invented review tasks in `qm-s1-edition`:** Single-defect synthetic tasks are weaker evidence than real external bug PRs (later tested in [2026-12-07: review-proven-bugs](2026-12-07-review-proven-bugs.md)).
- **Joint cut attribution in `prompt-archaeology-joint`:** Because `memory-skills` and `tool-descriptions` were cut together, the -60.4 pp loss cannot be formally isolated to one layer (though auto-memory mechanism points strongly to `memory-skills`).
- **Untested cuts on OpenClaw and Codex:** Both full setups hit 0/12 floor on v0.4 memory tasks (no `gbrain` mounted), so OpenClaw minimal and Codex identity remain `CUT-CANDIDATE` untested on hard tasks rather than proven harmless.

## 7. Counterexamples & nulls

- **Auto-memory leak tradeoff:** Cutting Claude Code's prompt eliminated the 8/48 cross-member leaks only because the agent remembered nothing at all (0/96 passes), not because it became safer.
- **Codex identity cut (-3% cost):** Removing Codex's 639-byte identity prompt saved $0.004/trial on v0.3 with unchanged pass rate, but remains untested on tasks where Codex has non-zero headroom.

## 8. Pinned evidence & reproduction

- **Frozen commits:** `8e45a866` (`2026-11-06-qm-s1-edition`), `ee8e4747` (`2026-11-01-prompt-archaeology`), `df058039` (`2026-11-06-prompt-archaeology-joint`).
- **(a) Reproducing the analysis from archived results (offline, keyless, $0):**
  ```sh
  bun run verify --run 2026-11-06-qm-s1-edition --fetch-archives
  bun run verify --run 2026-11-06-prompt-archaeology-joint --fetch-archives
  ```
  Both recipes use archived trial bundles (`uses_trials_archive: true`): running without `--fetch-archives` prints `ARCHIVED` (0 rebuilt); passing `--fetch-archives` downloads the archived trial inputs and deterministically rebuilds the primary and corrected tables with zero API keys.
- **(b) Rerunning the underlying model experiments (paid API, live execution):**
  Requires live `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` credentials, Docker containers, and metered API calls. Follow each folder's `reproduce.md` and `PREREGISTRATION.md`.

## 9. Corrections & linked updates

- **QM grader correction (2026-11-29):** [docs/benchmarks/2026-11-06-qm-s1-edition/correction/README.md](../benchmarks/2026-11-06-qm-s1-edition/correction/README.md) withdrew `CUT-CANDIDATE` after re-grading decoy context citations (pooled -0.2 pp -> +2.7 pp; Sol -6.3 pp -> +2.3 pp).
- **Topic summary:** [findings/prompt-cuts/README.md](../../findings/prompt-cuts/README.md).
- **Later real-bug review tests:** [2026-12-07: review-proven-bugs](2026-12-07-review-proven-bugs.md).

## 10. Next test

Test stripping Claude Code's `tool-descriptions` layer *alone* (while keeping `memory-skills` intact) on hard coding and memory tasks, and test QM review skills on real external bug PRs with an audited clean control bank rather than synthetic single-defect tasks.
