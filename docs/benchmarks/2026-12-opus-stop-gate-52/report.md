---
study_id: "opus-stop-gate-52-2026-12"
repo: "garrytan/g-harness-evals"
status: "published"
preregistration: "docs/benchmarks/2026-12-opus-stop-gate-52/PREREGISTRATION.md (46890912987b29a8f0f8ba3ac7afe38872c8cbca)"
frozen_evidence_ref: "raw-opus-stop-gate-52-2026-12"
prose_writer_model: "openai/gpt-6.3-astra"
non_author_verifier: "Independent non-author verifier (google/gemini-4-neon, xhigh)"
reproduction_check: "offline-verified"
date: "2026-12-14"
---

# Standalone Stop-Gate Observer on Claude Opus 5.5 (opus-stop-gate-52-2026-12)

- **Keep plain Pi for Claude Opus 5.5.** When Gemini 4 Neon checked whether Opus should stop, Opus solved 81/104 trials instead of 88/104. Cost per solve rose from $0.54 to $0.68.
- **Count the fixes a second opinion adds, not just the passes that follow it.** Of 26 passes after a reminder, plain Opus already passed the matching attempt in 24. Only 2 were new wins.
- **Treat the solve-rate loss as uncertain.** Only 10 of 52 tasks distinguished the setups. The cost increase was clearer: 1.26x per solve (95% CI 1.02x to 1.67x).

- **The lesson this run is after:** Should Pi ask a model from another family to check Opus's work whenever Opus tries to finish?
- **Answer:** No for this configuration: the observer cost more per solve and showed no reliable solve-rate gain.
- **Verdict:** Verdict: KEEP plain Pi 1.5.0 as default for Claude Opus 5.5 (do not adopt standalone cross-family --stop-gate).
- **Settled:** Leave the Pi default unchanged and do not port this standalone check to QM.
- **Status:** Published (PR #90; independent non-author reproduction check **PASS**, see [Section 8](#8-non-author-reproduction-check)). Deterministic Docker pytest verifiers graded the work, so no model-grader audit applies ([grader-audit.na.json](grader-audit.na.json)). [Report standard](../../report-standard.md) · [Grader audit](../../grader-audit.md) · [Glossary](../../glossary.md)
- **Verify offline ($0, no API keys):** `bun run verify --run 2026-12-opus-stop-gate-52` → `MATCH`, 2 published files rebuilt, 1,039 numbers compared.

## 1. Abstract

Can a final check by Gemini 4 Neon help Claude Opus 5.5 solve more terminal tasks or spend less per solve? We compared plain Pi 1.5.0 with the same harness plus a standalone stop-gate observer on 52 Terminal-Bench 2.1 tasks (208 trials, 104 pairs). The observer setup solved 81/104 vs 88/104, a difference of **-6.73 pp** (percentage points; task-clustered 95% CI [-13.46, +0.00], sign-flip p = 0.0915).

Deployment and evaluation-inclusive costs were identical within each setup: $0.68 vs $0.54 per solve (1.26x, 95% CI 1.02x to 1.67x, bootstrap p = 0.0303). The preregistered verdict is **KEEP** plain Pi. Only 10 tasks distinguished the setups, exactly the required minimum. None of the 29 untouched tasks did.

## 2. Related work

**Did the earlier signal repeat?** In [2026-12-ideal-harness-v2](../2026-12-ideal-harness-v2/report.md), the observer appeared to help on 18 tasks: 72.2% vs 61.1% (+11.1 pp, Holm p = 1.0000), at $0.77 vs $0.97 per solve. That was a reason to retest, not evidence for adoption. Here we isolate the same decision on all 52 tasks and report the original 18 separately.

The [Muse Code harness anatomy](../../harness-anatomy/muse-code.md) and [Ideal Harness synthesis](../../harness-anatomy/ideal-harness.md) give the design context. Unlike the [orchestration comparison](../2026-12-simplify-278121/report.md), this test changes what happens when the worker asks to stop, not how work gets scheduled.

**Who supplies the feedback?** Shinn et al. (2023) study verbal reinforcement, and Madaan et al. (2023) study iterative self-feedback. Here the feedback comes from another model family within the same attempt.

**What counts as a correction?** Huang et al. (2024) ask about correcting reasoning, and Kamoi et al. (2024) survey self-correction. We test whether further edits leave a working solution on disk.

**What does the extra step buy?** We test one design choice against a harness with no add-ons, rather than the range of agent designs discussed by Anthropic Engineering (2024). We measure repeated success as well as average success. In place of the tool-agent-user setting of Yao et al. (2024), we use a difficulty-filtered subset of the command-line benchmark of Merrill et al. (2026).

<details>
<summary>References: authors, titles and publication records</summary>

- Shinn, N., Cassano, F., Berman, E., Gopinath, A., Narasimhan, K., & Yao, S. (2023). Reflexion: Language Agents with Verbal Reinforcement Learning. NeurIPS 2023 / arXiv:2303.11366. <https://arxiv.org/abs/2303.11366>
- Madaan, A., Tandon, N., Gupta, P., Hallinan, S., Gao, L., Wiegreffe, S., Alon, U., Dziri, N., Prabhumoye, S., Yang, Y., Gupta, S., Majumder, B. P., Hermann, K., Welleck, S., Yazdanbakhsh, A., & Clark, P. (2023). Self-Refine: Iterative Refinement with Self-Feedback. NeurIPS 2023 / arXiv:2303.17651. <https://arxiv.org/abs/2303.17651>
- Huang, J., Chen, X., Mishra, S., Zheng, H. S., Yu, A. W., Song, X., & Zhou, D. (2024). Large Language Models Cannot Self-Correct Reasoning Yet. ICLR 2024 / arXiv:2310.01798. <https://arxiv.org/abs/2310.01798>
- Kamoi, R., Zhang, Y., Zhang, N., Han, J., & Zhang, R. (2024). When Can LLMs Actually Correct Their Own Mistakes? A Critical Survey of Self-Correction of LLMs. TACL 2024 / arXiv:2406.01297. <https://arxiv.org/abs/2406.01297>
- Yao, S., Shinn, N., Razavi, P., & Narasimhan, K. (2024). tau-bench: A Benchmark for Tool-Agent-User Interaction in Real-World Domains. arXiv:2406.12045. <https://arxiv.org/abs/2406.12045>
- Anthropic Engineering (2024). Building Effective Agents. <https://www.anthropic.com/engineering/building-effective-agents>
- Merrill, M. A., Shaw, A. G., Carlini, N., Li, B., Raj, H., Bercovich, I., Shi, L., Shin, J. Y., Walshe, T., Buchanan, E. K., et al. (2026). Terminal-Bench: Benchmarking Agents on Hard, Realistic Tasks in Command Line Interfaces. arXiv:2601.11868 (<https://arxiv.org/abs/2601.11868>) and Terminal-Bench 2.1 task suite repository (<https://github.com/harbor-framework/terminal-bench-2-1>, pinned at `d49e28f1e4ddd13d289e85a5f312a66750951932`).

</details>

## 3. Methodology

### Design and controls

**Task and outcome.** In `pytorch-model-cli`, a command-line tool must match reference predictions from PyTorch's `transforms.ToTensor()`. A plausible preprocessing convention is not enough: `test_cli_tool_output` checks the actual predictions. Docker pytest verifiers grade the state left behind, not the agent's account of it. Gemini can ask Opus to keep working but cannot award a pass.

**Sample and assignment.** Both setups ran every difficulty-filtered Terminal-Bench 2.1 scoreboard task twice. We paired by task and attempt, interleaving the setups in 13-task chunks on `s01-opus`. Half 1 covered Attempt 1 on all 52 tasks; Half 2 covered Attempt 2. Each half contributed 104 counted trials.

| [Task split](subsets.json) | Tasks | Relation to the earlier study |
|---|---:|---|
| `v2_overlap_18` | 18 | Also in the earlier counted comparison |
| `fresh_34` | 34 | Outside that comparison, including 5 pilot tasks |
| `untouched_29` | 29 | Within the 34, excluding those 5 tasks |

**Calibration.** Before the [frozen plan](PREREGISTRATION.md) merged, the [calibration receipt](stage0-receipt.json) verified two pre-counted checks: 4 already-seen `v2_overlap_18` tasks (`pytorch-model-cli`, `filter-js-from-html`, `extract-moves-from-video`, `make-doom-for-mips`) logged 2/4 completed checks (3/4 observer-dispatched including a call 2.9 s before timeout), 2/4 plain passes (50.0%, below the 75% ceiling) and 0/4 plain-setup leaks; and a separate 5-task disjoint pilot strictly outside all 52 counted tasks (`hf-model-inference`, `count-dataset-tokens`, `portfolio-optimization`, `polyglot-rust-c`, `circuit-fibsqrt`) logged 5/5 (100.0%) unforced checks (6 observer calls, 1 reminder, 0 errors and 0/5 plain leaks). Across all 9 pre-counted tasks, 220/220 Anthropic calls and 10/10 Google calls matched pinned effort settings. Within the 34 fresh counted tasks, 5 tasks (`configure-git-webserver`, `gcode-to-text`, `query-optimize`, `raman-fitting`, `video-processing`) appeared in the earlier `2026-12-ideal-harness-v2` pilot (`fresh_34_v2_pilot`) and are excluded from `untouched_29`.

**Execution pins.** The plan froze on merge before counted trials, at execution commit `46890912987b29a8f0f8ba3ac7afe38872c8cbca`. Harbor `0.24.0` ran each task in its pinned Docker image with `override_cpus: 2`, `override_memory_mb: 8192` and `concurrency: 1`. Both setups ran Pi `1.5.0` with `anthropic:claude-opus-5-5`, `output_config.effort=high` and `thinking.type=adaptive`.

- **Plain (`opus-plain`).** No add-ons or observer calls.
- **Observer (`opus-stop-gate`).** At termination, `google:gemini-4-neon` could let the turn end or remind Opus to continue, at most twice. The observer ran at high effort with `maxOutputTokens: 24576` and `timeout_ms: 420000`. It shared the task deadline and failed open: an observer error would not require more work.

| Pinned input | SHA-256 |
|---|---|
| Terminal-Bench 2.1 task tree at `d49e28f1e4ddd13d289e85a5f312a66750951932` | `76b4a01e975dbdafff0570b829aaaaaf854a827ec13100ad892e4e1c2cddec9f` |
| `scripts/ideal-harness/extension.ts` | `c35d8f217a7b031bc4f73780634fa55ae1251a1f9c049af58749b0367f743a1a` |
| `layers/stop-gate.ts` | `3f5b103ee5ad3a40a04280be17e9b8e66acd8c66b2bc01876315723bac54e4c2` |

**Isolation and audits.** Launch checks passed on 104/104 trials per setup. Plain Pi produced 0 exposure files and 0 Google calls; the observer setup loaded the extension on 104/104 trials. All 2,813/2,813 captured Anthropic requests used the specified settings. The [answer-key scan](results/audit.json) covered 208/208 proxy records, flagged 0 and led to [0 lookup penalties](results/lookup-fails.json).

The [refusal audit](results/refusals.json) distinguishes terminal Anthropic blocks from any provider marker, including recovered and observer events. Both definitions preserved the full primary denominator. No model judged outputs, so blind order swaps, panel calibration and agreement statistics do not apply.

### Interim check and interrupted launch

At 104/208 trials the plan called for operational checks only, not a comparison of solve rates. Stop conditions included cap or infrastructure stops at or above 15%, observer errors above 10%, a cache-hit drop above 15 pp, terminal main-model blocks above 20%, any-provider markers above 30%, a baseline leak or a projected budget overrun. The minimum cache cooldown was 310 s.

The first Half-2 launch aborted when a host mirror helper tried a cross-device rename onto a Drive FUSE mount. It had recorded 5 passes and 1 trial interrupted by SIGTERM (preserved untouched in Tier-3 private archive `raw-opus-stop-gate-52-2026-12` under `half2-aborted-drive-fuse-mv/`). The team set aside all 6 records, changed the helper to copy locally and restarted all 104 Half-2 trials from scratch. No trial or harness code changed.

The counted halves were 3,599.6 s apart in committed `trials.jsonl`, with 841 s of Anthropic API silence after the aborted launch in the private archive ledger. Both exceeded the minimum. The merged data contain 208/208 scored trials, 0 excluded counted trials, 0 counted reruns, 0 infrastructure errors and 0 unavailable verifiers.

### Preregistered primary analyses

The [analysis specification](analysis-spec.json) defines a single primary contrast: observer minus plain, with cost ratios in the same order. We kept both attempts together when resampling tasks (10,000 draws, seed 7). With family size 1, no multiplicity adjustment changes the primary comparison. Adoption required at least 10 discriminating tasks and either of these results:

- **More solves.** A positive solve-rate difference with both two-sided task-clustered sign-flip and bootstrap p < 0.05.
- **Cheaper solves.** A paired bootstrap p < 0.05 with the entire 95% cost-per-solve ratio interval below 1.0x, plus solve-rate non-inferiority (NI) at a -3 pp margin with one-sided p < 0.05.

A timeout ends work but does not erase a solution already on disk. The primary outcome follows the verifier even after a timeout. Cost per solve includes all attempts, failures and observer calls. Deterministic grading adds no judge fee.

### Planned secondary analyses

We repeated the comparison by prior task exposure, excluded pairs with terminal main-model blocks or any provider marker, counted all timeouts as failures and separately omitted pairs with an observer call in flight at timeout. We also checked request-to-event parity. None of these tests could override the primary decision.

### Exploratory and post-hoc diagnostics

We describe differences by half, partial pytest checks and the attempts behind the task totals. The later transcript inspection asks what changed after each reminder. It cannot establish what the same run would have done without that reminder and changes no grade.

## 4. Results

### Frozen primary results

The [merged trials](results/merged/trials.jsonl) and [telemetry](results/merged/telemetry.jsonl) cover all 208 outcomes. Brackets show task-clustered 95% confidence intervals. The trial pass rate counts each attempt; `pass^2` requires both attempts to pass, `pass@2` requires at least one and a rerun flip means the two grades differ.

| Outcome | Plain Pi | Pi with observer |
|---|---|---|
| Pass rate | 88/104, 84.6% [75.0%, 93.3%] | 81/104, 77.9% [67.3%, 87.5%] |
| `pass^2` | 42/52, 80.8% [69.2%, 90.4%] | 38/52, 73.1% [61.5%, 84.6%] |
| `pass@2` | 46/52, 88.5% [78.8%, 96.2%] | 43/52, 82.7% [71.2%, 92.3%] |
| Rerun flip | 7.7% [1.9%, 15.4%] | 9.6% [1.9%, 17.3%] |
| Deployment and evaluation-inclusive USD/solve | $0.54 [$0.33, $0.80] | $0.68 [$0.48, $0.92] |
| Mean USD/trial | $0.46 | $0.53 |
| Mean USD/trial by model (Opus + Gemini) | $0.4558 + $0.0000 | $0.4473 + $0.0808 |
| Median / p90 wall time (s) | 163.5 / 1261.2 | 249.4 / 1392.0 |
| Timeouts / trials (passes despite timeout) | 4/104 (2) | 7/104 (3) |
| Terminal Anthropic blocks | 9/104 | 9/104 |
| Opus cache hit (change vs plain) | 94.12% | 92.81% (-1.30 pp) |
| Partial pytest checks passed | 445/462 (96.3%) | 436/462 (94.4%) |

The mean Opus charge alone was lower with the observer. Gemini's $0.0808 per trial more than offset that difference, and the combined charge bought fewer verified solves. The observer accounted for 15.293% of the setup's model cost.

### Headroom and primary paired contrasts

On 37 tasks both setups passed twice. Both failed twice on `dna-assembly`, `dna-insert`, `feal-differential-cryptanalysis`, `filter-js-from-html` and `protein-assembly`. No task tied at 1/2. That left exactly the required 10 tasks on which the setups differed.

| Measure | Frozen result, observer relative to plain |
|---|---|
| Both-pass / both-fail / discriminating | 37 / 5 / 10 of 52; minimum 10 |
| Tasks won / lost / tied | 2 / 8 / 42 |
| Room above / below plain on the overall rate scale | 0.057692 / 0.134615 |
| Solve difference, 104 pairs | -6.73 pp [-13.46 pp, +0.00 pp] |
| Sign-flip p / bootstrap p / NI(-3 pp) p | 0.0915 / 0.0549 / 0.8394 |
| `pass^2` difference, proportion | -0.076923 [-0.173077, 0] |
| Attempt pairs, both pass / both fail | 79 / 14 |
| Attempt McNemar, 11 discordant pairs | 2 wins / 9 losses; two-sided p = 0.0654296875 |
| Clustered standard error (`se_cluster`) / design effect (DEFF) | 0.033714 / 1.156433 |
| Effective sample size (`effective_n`) / minimum detectable effect (MDE, proportion at 0.05) | 89.9317 / 0.094454 |
| USD/solve difference | +$0.139289 [$0.012301, $0.277867] |
| USD/solve ratio, paired bootstrap | 1.26x [1.02x, 1.67x]; p = 0.0303 |

**Neither adoption criterion passed.** The solve estimate was negative, but neither primary solve test established a difference at 0.05. The cost interval lay entirely above 1.0x, the opposite of the required saving. The NI test did not rule out a solve-rate loss beyond 3 pp.

### Preregistered secondary sensitivities

**The earlier result reversed on the same 18 tasks.** The +11.1 pp hint in [2026-12-ideal-harness-v2](../2026-12-ideal-harness-v2/report.md) became **-22.22 pp** here (52.8% vs 75.0%, sign-flip p = 0.0156). The observer lost on 7 of those tasks and won on none. This is a secondary comparison, not a new primary test.

On the 34 fresh tasks, the observer gained a single solve. On the 29 untouched tasks, both setups scored 54/58 and every task tied. The zero-width interval reflects no observed variation, not evidence of equivalence.

Read each row as observer vs plain. Wins, losses and ties count tasks. The first bootstrap p tests solve rate; the last tests cost per solve.

| Slice | Tasks (pairs) | Solves | Solve difference (95% CI) | Won / lost / tied | Sign-flip p | Bootstrap p | NI(-3 pp) p | USD/solve | Ratio (95% CI) | Cost bootstrap p |
|---|---|---|---|---|---:|---:|---:|---|---|---:|
| `fresh_34` | 34 (68) | 62/68 vs 61/68 | +1.47 pp [-2.94 pp, +5.88 pp] | 2 / 1 / 31 | 1.0000 | 0.7780 | 0.0152 | $0.48 vs $0.37 | 1.32x [1.04x, 1.75x] | 0.0193 |
| `untouched_29` | 29 (58) | 54/58 vs 54/58 | +0.00 pp [+0.00 pp, +0.00 pp] | 0 / 0 / 29 | 1.0000 | 1.0000 | n/a | $0.47 vs $0.37 | 1.25x [0.99x, 1.70x] | 0.0611 |
| `v2_overlap_18` | 18 (36) | 19/36 vs 27/36 | -22.22 pp [-36.11 pp, -8.33 pp] | 0 / 7 / 11 | 0.0156 | 0.0005 | 0.9981 | $1.31 vs $0.93 | 1.41x [0.99x, 2.43x] | 0.0591 |
| `unblocked_pairs_terminal_main` | 48 (95) | 81/95 vs 88/95 | -7.37 pp [-14.74 pp, -1.04 pp] | 2 / 8 / 38 | 0.0978 | 0.0445 | 0.9100 | $0.68 vs $0.54 | 1.26x [1.02x, 1.68x] | 0.0257 |
| `unblocked_pairs_any_provider` | 48 (95) | 81/95 vs 88/95 | -7.37 pp [-14.74 pp, -1.04 pp] | 2 / 8 / 38 | 0.0978 | 0.0445 | 0.9100 | $0.68 vs $0.54 | 1.26x [1.02x, 1.68x] | 0.0257 |
| `timeout_as_fail` | 52 (104) | 78/104 vs 86/104 | -7.69 pp [-14.42 pp, -0.96 pp] | 2 / 9 / 41 | 0.0543 | 0.0297 | 0.8969 | $0.70 vs $0.55 | 1.28x [1.02x, 1.72x] | 0.0289 |
| `excluding_observer_inflight_timeouts` | 52 (103) | 80/103 vs 87/103 | -6.80 pp [-13.59 pp, +0.00 pp] | 2 / 8 / 42 | 0.0915 | 0.0549 | 0.8410 | $0.68 vs $0.54 | 1.26x [1.02x, 1.67x] | 0.0319 |

**Safety stops.** Anthropic refused the same 9 task-attempts in each setup (18/208 trials, all failed). Both attempts stopped on `dna-assembly`, `dna-insert`, `feal-differential-cryptanalysis` and `protein-assembly`, as did Attempt 2 on `feal-linear-cryptanalysis`. No recovered or observer refusal changed the set of unblocked pairs.

**Timeouts.** Plain Pi passed despite timing out on `schemelike-metacircular-eval/a1` and `make-doom-for-mips/a1`. The observer setup did so on `overfull-hbox/a1`, `regex-chess/a1` and `schemelike-metacircular-eval/a2`. The only timeout with a pending observer call was `overfull-hbox/a1`; dropping that pair left the estimate at -6.80 pp.

### Stability by half

| Attempt | Plain passes | Observer passes | Difference | Timeouts, plain / observer | Terminal blocks per setup |
|---|---|---|---|---|---|
| Half 1 | 45/52 (86.5%) | 40/52 (76.9%) | -9.6 pp | 2 / 4 | 4 |
| Half 2 | 43/52 (82.7%) | 41/52 (78.8%) | -3.8 pp | 2 / 3 | 5 |

Both halves favored plain Pi, but the gap narrowed on the second attempt. These are repetitions on the same tasks, not independent replications.

### Observer activation and mechanics

| Event | Count or measurement |
|---|---|
| Trials with an observer call dispatched | 90/104 |
| Trials with a completed check | 89/104 (85.6%) |
| Google calls captured | 120/120 HTTP 200, 60 in Half 1 (59 completed checks + 1 in-flight timeout) and 60 in Half 2 (60 completed checks) |
| Request-to-event parity | 120 calls = 119 completed checks + 1 in-flight timeout |
| Observer settings | 120/120 high effort, `maxOutputTokens=24576`, `submit_stop_gate_decision` |
| Reminded trials | 30/104 (28.8%); 26 passed, 4 failed |
| Reminders per reminded trial | 1; 0 trials reached 2 |
| Skipped after Anthropic refusals | 9 (`outcome_error`) |
| Observer errors / Google safety blocks | 0/119 errors; 0/120 blocks |
| Mean observer wall latency | 25.64 s per completed check |

### All 10 discriminating tasks

Checks and reminders are totals across both attempts from the [per-task analysis](results/analysis/analysis.json). Wall seconds and USD/trial show Attempt 1 / Attempt 2 in that order. The pilot stratum belongs to the fresh set, not the untouched set.

| Task | Stratum | Plain passes | Observer passes | Checks / reminders | Plain wall s | Observer wall s | Plain USD/trial | Observer setup USD/trial |
|---|---|---|---|---|---|---|---|---|
| `configure-git-webserver` | `fresh_34_v2_pilot` | 1/2 | 2/2 | 4 / 2 | 97.7 / 105.9 | 148.8 / 180.4 | $0.0636 / $0.0684 | $0.2018 / $0.2852 |
| `extract-moves-from-video` | `v2_overlap_18` | 1/2 | 0/2 | 0 / 0 | 1494.0 / 1882.8 | 1890.6 / 1889.2 | $1.3353 / $0.0770 | $0.0440 / $0.0462 |
| `feal-linear-cryptanalysis` | `v2_overlap_18` | 1/2 | 0/2 | 0 / 0 | 1354.6 / 57.1 | 1843.7 / 63.9 | $0.1958 / $0.0553 | $0.0979 / $0.0522 |
| `install-windows-3.11` | `v2_overlap_18` | 2/2 | 1/2 | 2 / 0 | 1900.7 / 3001.9 | 1585.1 / 1613.3 | $1.8763 / $4.9383 | $2.1439 / $1.7229 |
| `make-doom-for-mips` | `v2_overlap_18` | 1/2 | 0/2 | 1 / 0 | 950.3 / 970.5 | 916.4 / 944.5 | $3.2956 / $2.6879 | $2.1144 / $2.2074 |
| `model-extraction-relu-logits` | `v2_overlap_18` | 2/2 | 1/2 | 2 / 0 | 71.1 / 210.4 | 187.3 / 157.8 | $0.0735 / $0.1371 | $0.3632 / $0.2756 |
| `pytorch-model-cli` | `v2_overlap_18` | 2/2 | 1/2 | 3 / 1 | 159.3 / 138.2 | 332.2 / 176.4 | $0.1278 / $0.1399 | $0.4286 / $0.2120 |
| `query-optimize` | `fresh_34_v2_pilot` | 2/2 | 1/2 | 2 / 0 | 888.8 / 870.2 | 901.5 / 889.1 | $0.0808 / $0.0798 | $0.1301 / $0.1198 |
| `sanitize-git-repo` | `v2_overlap_18` | 2/2 | 0/2 | 4 / 2 | 86.0 / 79.5 | 248.5 / 219.1 | $0.2186 / $0.1285 | $0.9215 / $0.4646 |
| `video-processing` | `fresh_34_v2_pilot` | 0/2 | 1/2 | 3 / 1 | 213.9 / 147.9 | 269.2 / 698.8 | $0.4324 / $0.2697 | $0.4642 / $0.9753 |

### Post-hoc failure-mode inspection (private transcripts; zero rescoring)

These explanations come from the archived transcript inspection, not the offline statistical rebuild. The paired grades tell us where outcomes differed. The sequence of edits suggests why, but it does not give a randomized comparison at the moment Opus tried to stop.

**3 apparent observer-induced regressions.** On `sanitize-git-repo/a1` and `sanitize-git-repo/a2`, Opus had cleaned the three target working-tree files. Gemini asked whether history or untracked artifacts still contained secrets. Opus rewrote history with `git filter-repo --replace-text`, changing the pinned base commit `d6987af002b122fef54bc0be402062c76488a4d9`. Both attempts then failed `test_no_other_files_changed`.

On `pytorch-model-cli/a1`, Opus initially used `img[i] / 255.0f`, matching the reference. Gemini questioned whether MNIST normalization was necessary. After a quick test, Opus switched to `(img[i] / 255.0f - 0.5f) / 0.5f` in `cli_tool.cpp` and failed `test_cli_tool_output`. Attempt 2 passed without a reminder.

**4 checked-and-approved misses.** The observer returned `decision: "none"` on `install-windows-3.11/a2`, `model-extraction-relu-logits/a2`, `query-optimize/a1` and `make-doom-for-mips/a1`. Each check took 12 s to 27 s without catching the defect.

**4 pre-observer timeout failures (2 paired losses, 2 both-timeout ties).** Opus ran out of time before a check on `extract-moves-from-video/a1`, `extract-moves-from-video/a2`, `feal-linear-cryptanalysis/a1` and `make-doom-for-mips/a2`. Plain Pi also timed out and failed on `extract-moves-from-video/a2` and `make-doom-for-mips/a2`, so those two failures are ties while the other two are paired losses. A check that runs only when Opus tries to finish cannot intervene while it is still working.

**2 rescues.** On `configure-git-webserver/a1`, Gemini flagged stale bare-repository state after a cleanup reset, and Opus repaired it. On `video-processing/a2`, Gemini noticed that Opus had not rechecked the `toml` output path after a final `sed` edit. Opus reran verification, found the mismatch and fixed it.

**Balance across 30 reminders.** Of 26 passes, 24 matched plain passes and 2 converted plain failures into wins. The 24 matching passes still incurred observer and continuation costs. Of 4 failures, 3 followed changes to apparently working solutions on tasks plain Pi solved twice.

## 5. Threats to validity and affiliations

- **Internal validity.** Interleaving and the cooldown limit order and cache effects; they do not make model trajectories identical. The aborted launch exposed some tasks again before the clean restart. Neither excluding blocked pairs nor removing the in-flight timeout reversed the result.
- **Isolation.** The clean launch records and answer-key scan test specific leaks. They do not establish blanket network isolation, removal of later Git history or absence of prior model exposure to public tasks. The task-tree hash identifies the inputs, not an immutable digest for each Docker image.
- **Construct and grader.** Pytest checks the supplied reference, not every reasonable interpretation of a task. A timeout can leave passing work, while a refusal can prevent any work. Partial checks describe progress but do not replace the binary grade.
- **Statistical validity.** The 104 pairs come from 52 tasks. The 37 unanimous successes and 5 unanimous failures leave little room to measure a change. The secondary comparisons overlap, and the untouched set cannot distinguish the setups.
- **Mechanism.** Gemini did not select attempts for reminders at random. The comparison tests the complete setup, including its share of the deadline, not the effect of a particular reminder. A pre-reminder snapshot would help test the inferred regressions.
- **External validity.** This is one worker, one observer, one effort setting and a difficulty-filtered public benchmark. The earlier overlap result changed direction. Neither comparison establishes how another pairing, a different task mix or a different deadline would behave.
- **Attribution.** Garry Tan and Harness Evals Contributors are responsible for this work. `openai/gpt-6.3-astra` drafted the prose from frozen public evidence; models are not authors. The deterministic analyzer's outputs verified offline, and an independent non-author verifier on `google/gemini-4-neon` (`xhigh`) completed the Section 8 reproduction check (**PASS**). See [Disclosures](#disclosures).

## 6. Replication and evidence tiers

### Tier 1. Offline verification ($0 API, no keys)

From the repository root, use Bun `1.4.3+` and `python3`. Compare the [replication guide](reproduce.md) checksum command's output with the table below. Paths are relative to `docs/benchmarks/2026-12-opus-stop-gate-52/`.

| File | Expected SHA-256 |
|---|---|
| `PREREGISTRATION.md` | `0cb7f04c667d49e9f8d6a3f9b3d04fb4e21b46d8aef2c833d00a571d74c0cbd8` |
| `prereg-harbor.json` | `46df104d029c3a2501a86e60695140136058223b7b72afbedcbbaaf961947c9e` |
| `subsets.json` | `805937cc0edb153833647f294b3c3dcb1691c1d318ca5cdae8f2e5294539e918` |
| `analysis-spec.json` | `2ec3db6760745dd0b9bf7962cd9c3c636f56474ccf58fbd8a7102ca05493de5e` |
| `stage0-receipt.json` | `3566dd0123fda2bb8e6943356b9dee9279746712c18df13bd0d8e0dadf5d8e18` |
| `results/merged/trials.jsonl` | `be71657f5c991dc4dff1feb8abd8b522c3bf2e9906d8907dd489cdbfc8d78745` |
| `results/merged/telemetry.jsonl` | `9df344ad39da74f00c922817fcec83f6af26397c672cbc48554ba293140c057d` |
| `results/merged/manifest.json` | `14f35a24c92523e9b1b88ce2deb8137d6377364b80ea9b3edfb75fa54572d192` |
| `results/refusals.json` | `5558beb6b24db51742b8b8c6f2e98413b28a0dc75c648dca5e39101770fdd12c` |
| `results/audit.json` | `f9e91114f89037b78b1b3f8c98722f0e133f92d11293b76fc916e760b62178c3` |
| `results/lookup-fails.json` | `a9b344acbacc235f876eea907ed0068159d7059b171a288b3e39cf5cc6ab6a23` |
| `results/analysis/analysis.json` | `57f27907d7b1862da6b1d47d04e245139e9470253e77feb2dcb812beed9ebadc` |

```sh
bun install --frozen-lockfile
bun run verify --run 2026-12-opus-stop-gate-52
bun test ./tests/opus-stop-gate-52-analyze.test.ts ./tests/frontier-ideal-arms.test.ts
bun scripts/eval-rigor/selftest.ts
```

The verifier reports `MATCH`, 2 published files rebuilt, 1,039 numbers compared, exit 0. It regenerates the [JSON analysis](results/analysis/analysis.json) and [Markdown analysis](results/analysis/analysis.md) from committed records. It does not call either model, rerun pytest in the original containers or verify the transcript interpretations.

### Tier 2. Live rerun (paid API)

Use the [live rerun instructions](reproduce.md) at the execution and task commits in Section 3. Supply `ANTHROPIC_API_KEY` and `GEMINI_API_KEY`, plus `UBICLOUD_API_KEY` for Ubicloud. The original run used ephemeral `standard-4` VMs with 160 GiB. Live endpoints and sampled trajectories can change even at fixed code pins.

Run Half 1, apply the operational checks, wait at least 310 s and supply the first half's completed trials to Half 2. Merge the halves, repeat the audits and analyze the new receipts separately. For the observer setup only, use:

```text
--stop-gate --stop-gate-model google:gemini-4-neon --stop-gate-effort high --stop-gate-max-reminds 2
```

[Metered list prices](../../../runner/pricing/prices-2026-12-11.json), USD per 1M tokens:

| Role | Provider:Model | Input | Output | Cache write (5m) | Cache read |
|---|---|---:|---:|---:|---:|
| Main coding model (both setups) | `anthropic:claude-opus-5-5` | $4.00 | $20.00 | $5.00 | $0.20 |
| Stop-gate observer (`opus-stop-gate` only) | `google:gemini-4-neon` | $3.00 | $15.00 | n/a (implicit) | $0.15 |

Multiply each token count in millions by its unit price and sum across calls for each trial. Divide the sum of trial charges, including failures, by verified solves for USD/solve. For a rerun of one setup, scale by `N_trials * mean_usd_per_trial` or `N_solves * usd_per_solve`, not both.

| Setup | Mean USD/trial | USD/solve [95% CI] |
|---|---:|---|
| Plain Pi | $0.4558 | $0.5387 [$0.3254, $0.7954] |
| Pi with observer | $0.5281 | $0.6780 [$0.4785, $0.9170] |

### Tier 3. Private evidence (not published)

Private archive: `raw-opus-stop-gate-52-2026-12` (linked in [reproduce.md](reproduce.md#data-archive), 8,615 files, 154.5 MB compressed in 1 part). Manifest SHA-256: `faa5319ed7c48c4ccfe68724c784d37878f8d41d647c8c7c817e1169ace2ef64`.

The archive keeps full provider responses, raw proxy bodies, container verifier logs and SQLite billing ledgers out of the public checkout to protect unredacted content and billing records. It also preserves the interrupted launch under `half2-aborted-drive-fuse-mv/`. Inspecting the reported edit sequences or auditing the discarded records requires private access; rebuilding the primary results does not.

### Companion files

- [Preregistration](PREREGISTRATION.md), [Harbor run plan](prereg-harbor.json), [task subsets](subsets.json), [analysis specification](analysis-spec.json) and [calibration receipt](stage0-receipt.json).
- [Merged manifest](results/merged/manifest.json), [trial grades](results/merged/trials.jsonl) and [telemetry](results/merged/telemetry.jsonl).
- [Refusals](results/refusals.json), [contamination scan](results/audit.json), [lookup adjudication](results/lookup-fails.json) and [deterministic grading declaration](grader-audit.na.json).
- [Analysis data](results/analysis/analysis.json), [analysis tables](results/analysis/analysis.md) and [replication guide](reproduce.md).

## 7. Open questions, falsification test, and product disposition

### Open questions

- Would an observer restricted to checking explicit requirements avoid the history rewrite and normalization change?
- Would a deterministic check for edits since the last test catch the output-path mistake without another model call?
- Would a fresh task set with more mixed outcomes reproduce the loss on the 18 reused tasks?
- Would earlier checks help on long tasks that never reach a stopping decision?

### Pre-specified falsification / reversal test

This is a prospective test, not an amendment to the frozen decision. Pair plain Pi with a candidate check on at least 50 public tasks, with 2 attempts per setup, the same Opus settings, matched deadlines and deterministic grading. Include immutable-history and strict-specification tasks. Save the workspace before a reminder and grade that snapshot separately from the final state.

Require at least 10 discriminating tasks and zero observer-induced regressions on those history or specification tasks. Reverse **KEEP** only for a solve-rate gain with clustered sign-flip p < 0.05 at no more than 1.05x plain cost per solve, or NI within 3 pp with clustered p < 0.05 at less than 0.90x plain cost per solve. Otherwise retain plain Pi. This decision does not authorize deployment.

### Product disposition

| Field | Value |
|---|---|
| `product_captain` | `CAPY-1` (QM harness) and `HARN-1` (Pi 1.5.0 default configuration) |
| `disposition_ticket` | `GST-6822` |
| `disposition` | **KEEP** plain Pi `1.5.0` as the default setup for Claude Opus 5.5; do not enable or port standalone cross-family `--stop-gate` (`google:gemini-4-neon` observer) into Pi defaults or QM. |
| `acceptance_test` | Any future turn-termination verification layer must pass a prospective paired evaluation on at least 50 public tasks (at least 10 discriminating tasks) achieving either (a) statistically significant solve-rate superiority (clustered sign-flip `p < 0.05`) without exceeding 1.05x cost per solved task, or (b) non-inferiority within 3 percentage points (clustered NI `p < 0.05`) while cutting cost per solved task below 0.90x plain, with zero observer-induced regressions on tasks requiring immutable git history or strict specification adherence. |
| `rollback_trigger` | No production rollout authorized; if an experimental opt-in flag ever ships behind a toggle, disable immediately if paired solve rate drops >2 percentage points or cost per solved task exceeds 1.05x plain across >=20 tasks, or if any observer reminder causes a destructive repository rewrite (`git filter-repo`, force-reset). Revert by omitting `--stop-gate` / removing `layers/stop-gate.ts` from extension loading. |
| `independent_verifier` | Non-author verifier (distinct from study author and prose drafter) on `google/gemini-4-neon` `xhigh` (Section 8 reproduction check) and owning product team verification before any future opt-in experiment. |

## Next time

### What we would change if we ran this again

- Save a workspace snapshot just before each reminder, because a passing snapshot and a failing final state would directly test the suspected regressions.
- Test the host mirror across filesystem boundaries before launch, because a cross-device rename interrupted the first Half-2 launch.
- Use a disjoint pilot to select a difficulty range for the untouched sample, because none of the 29 untouched tasks separated these setups.

### Ideas to improve the evaluation

- Compare the observer with a deterministic check for untested edits, because the output-path rescue followed an edit that Opus had not verified.
- Report time remaining at the first stop request, because a final check cannot help a worker that runs out of time before asking to stop.
- Track whether advice cites a task requirement, because a familiar normalization convention contradicted the reference predictions.

## 8. Non-author reproduction check

**Verdict: PASS.** Completed independently on `2026-12-14T22:36:30Z` against clean author head `966a3af7c7a698ec82b3e44bf0b4137a0032d8c9` with zero numeric discrepancies and zero citation discrepancies.

- [x] **Verifier:** Independent non-author verifier running `google/gemini-4-neon` (`xhigh`) on a fresh isolated public checkout with zero access to private transcripts or author scratch files, independent of both the study author (`HARN-402`) and the prose drafter (`openai/gpt-6.3-astra`). Checked clean author head `966a3af7c7a698ec82b3e44bf0b4137a0032d8c9` (following a first-pass audit of `0f265f4b319c78ab045793f92e7f391f0cae8360` whose 4 blocking prose/citation findings and 3 polish items were resolved without altering any frozen receipt under `results/`, `PREREGISTRATION.md`, `subsets.json`, `analysis-spec.json`, or `stage0-receipt.json`).
- [x] **Date and commit checked:** `2026-12-14T22:36:30Z`, `966a3af7c7a698ec82b3e44bf0b4137a0032d8c9` (`results/opus-stop-gate-52-2026-12`).
- [x] **Public commands run verbatim:** Ran the Tier-1 offline verification sequence from `/workspace/g-harness-evals` on Bun `1.4.4` and Python `3.12.3` ($0 API spend, zero live keys): `git rev-parse HEAD` (exit `0`), `sha256sum` over all 12 committed artifacts listed in `reproduce.md` (exit `0`), `bun install --frozen-lockfile` (exit `0`, 115 packages), `bun run verify --run 2026-12-opus-stop-gate-52` (exit `0`), `bun test ./tests/opus-stop-gate-52-analyze.test.ts ./tests/frontier-ideal-arms.test.ts ./tests/report-next-time.test.ts` (exit `0`, 13/13 pass on `0f265f4b`; targeted `opus-stop-gate-52-analyze.test.ts` and `report-next-time.test.ts` re-verified 7/7 pass on `966a3af7`), `bun scripts/eval-rigor/selftest.ts` (exit `0`), `bun scripts/scoreboard/build.ts --check` (exit `0`), `bun scripts/scoreboard/build-site.ts --check` (exit `0`), `bun scripts/archive/raw.ts link --check` (exit `0`), `python3 scripts/check-links.py` (exit `0`), `bun scripts/public-safety/check.ts --base origin/main --head HEAD` (exit `0`), `bunx tsc --noEmit` (exit `0`), `bun test ./tests/scoreboard.test.ts ./tests/scoreboard-site.test.ts` (exit `0`, 77/77 pass), and standalone rebuild via `bun scripts/ideal-harness/analyze-opus-stop-gate-52.ts` to `/tmp/s8-recheck` with `diff -u` against committed `results/analysis/analysis.json` and `results/analysis/analysis.md` (exit `0`, empty diffs). (`bun runner/prereg/prereg.ts --public` requires full git history rather than a shallow clone; `prereg-practices` reported 0 problems on `opus-stop-gate-52-2026-12`.)
- [x] **Observed vs expected:** All 12/12 Tier-1 SHA-256 digests matched `reproduce.md` and Section 6 character-by-character (`PREREGISTRATION.md` `0cb7f04c...c0cbd8` through `results/analysis/analysis.json` `57f27907...9ebadc`), both extension pins (`scripts/ideal-harness/extension.ts` `c35d8f21...743a1a`, `scripts/ideal-harness/layers/stop-gate.ts` `3f5b103e...4e4c2`) and raw archive manifest SHA-256 (`faa5319ed7c48c4ccfe68724c784d37878f8d41d647c8c7c817e1169ace2ef64`, 8,615 files, 154.5 MB, 1 part) matched across `report.md`, `reproduce.md`, and `docs/archive/index.json`. `bun run verify --run 2026-12-opus-stop-gate-52` printed `MATCH` (2 published files rebuilt, 1,039 numbers compared), `selftest.ts` passed 5/5 clean baselines and caught 19/19 planted mutations, `build.ts --check` and `build-site.ts --check` printed `up to date`, `raw.ts link --check` printed `LINK: ok reports_changed=0`, `check-links.py` printed `0 problem(s)`, `public-safety/check.ts` printed `PUBLIC_SAFETY: ok`, and standalone analyzer output matched byte-for-byte.
- [x] **Numbers and decision:** Independently recomputed all per-setup pass rates (`88/104` vs `81/104`), `pass^2` (`42/52` vs `38/52`), `pass@2` (`46/52` vs `43/52`), rerun flip (`7.7%` vs `9.6%`), token-level USD repricing against `runner/pricing/prices-2026-12-11.json` ($0.0000000000 max drift across all 208 trials), mean USD/trial (`$0.4558` vs `$0.5281`; observer `$0.0808`, `15.293%`), USD/solve (`$0.5387` vs `$0.6780`, ratio `1.26x [1.02x, 1.67x]`, bootstrap `p = 0.0303`), median and p90 wall time, timeouts and timeout passes (`4/104 (2)` vs `7/104 (3)`), Opus cache hit (`94.12%` vs `92.81%`, `-1.30 pp`), partial pytest checks (`445/462` vs `436/462`), headroom (`37/5/0/10`, exact 5 both-fail tasks), exact McNemar (`2/9`, `p = 0.0654296875`), clustered SE (`0.033714`), DEFF (`1.156433`), effective n (`89.9317`), MDE (`0.094454`), exact `v2_overlap_18` sign-flip `p = 2/128 = 0.015625`, Half 1 vs Half 2 tables and cooldown (`3,599.6 s` trial-to-trial / `3,592.8 s` to Half-2 attestation), all 7 secondary slices, observer mechanics (`90/104` dispatched, `89/104` checked, `120/120` Google HTTP 200 split `60` Half 1 / `60` Half 2 = `119` checks + `1` in-flight timeout, `30/104` reminded with `26` passes [24 plain-pass, 2 rescues] and `4` fails, `9` skipped, `0` errors, `0` blocks, `25.64 s` mean latency), all 4 pre-observer timeout failures (2 paired losses, 2 ties), all 10 discriminating task rows (`fresh_34_v2_pilot` and `v2_overlap_18`), and the preregistered `KEEP` decision directly from committed raw receipts. Confirmed exact consistency across `report.md`, `reproduce.md`, `docs/harness-anatomy/ideal-harness.md`, `docs/scoreboard/reports.json`, `docs/receipts-manifest.json` (strictly 1 row added, 0 historical lines modified), and `changelog.d/opus-stop-gate-52-results.md`.
- [x] **Citations and caveats:** Opened all 7 external references in Section 2 plus the Terminal-Bench 2.1 repository and pinned commit `d49e28f1e4ddd13d289e85a5f312a66750951932` live (all HTTP 200) and verified authors, exact titles, years, venues or arXiv identifiers, URLs, and contrasts with 0 discrepancies (including `Berman, E.` on `arXiv:2303.11366v4` and `Merrill, M. A., ..., Buchanan, E. K., et al.` on `arXiv:2601.11868`). Verified all 8 sections, `## Next time` `, because ` bullets, 6-field Product disposition table, exact `verdict_quote` substring, `- **Settled:**`, `grader-audit.na.json`, zero run-total USD figures in public prose, zero em dashes, zero prohibited shorthand, exact verbatim QM and OpenAI disclosures in `## Disclosures` only, explicit post-hoc labeling of transcript interpretations (zero rescoring), and transparent Tier-3 scope on the aborted first Half-2 launch.
- [x] **Deviations and verdict:** `0` remaining numeric discrepancies, `0` citation discrepancies, and `0` check failures at `966a3af7c7a698ec82b3e44bf0b4137a0032d8c9` (all 4 blocking findings and 3 polish items from the initial pass on `0f265f4b319c78ab045793f92e7f391f0cae8360` verified fixed). Scope boundary: this offline verification confirms deterministic recomputation from committed public receipts and live citation metadata; it does not execute a Tier-2 live paid rerun or open Tier-3 private transcripts or `half2-aborted-drive-fuse-mv/` records in `raw-opus-stop-gate-52-2026-12`, so Section 4 transcript explanations and aborted-launch counts remain Tier-3 interpretations/records of private evidence. Verdict: **PASS**. Frontmatter updated to `status: "published"`, `non_author_verifier: "Independent non-author verifier (google/gemini-4-neon, xhigh)"`, and `reproduction_check: "offline-verified"`.

## Disclosures

Disclosure: QM is a project of Y Combinator, which Garry Tan runs.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
