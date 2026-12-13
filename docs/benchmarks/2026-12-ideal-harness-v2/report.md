# Ideal Harness v2 modular layers on Pi 1.5.0: Claude Opus 5.5 and Gemini 4 Neon

We learned that stacking all four modular harness layers on Pi 1.5.0 (`ideal-full`: append-only context folding, project memory notes, lean diff review, and a stop-gate verifier) did not beat plain Pi 1.5.0 on either Claude Opus 5.5 or Gemini 4 Neon across 18 non-trivial Terminal-Bench 2.1 coding tasks (288 counted trials). You should keep plain Pi 1.5.0 as the default on both models rather than enabling the full stack.

We also learned that on Claude Opus 5.5, adding memory notes, diff review, and context folding on top of `stop-gate` raised cost per solved task by 51% ($1.16 vs $0.77, 1.51x [1.21x, 1.91x], Holm p = 0.0020) and nearly doubled median wall time (397.2 s vs 206.9 s) without adding solves (69.4% vs 72.2%, Holm p = 1.0000). On Opus 5.5, `stop-gate` alone was the strongest single layer (72.2% vs 61.1% plain, $0.77 vs $0.97 per solve, timeouts cut from 8 to 3), but on 18 tasks neither its +11.1 point gain nor its 21% cost drop cleared Holm p < 0.05. You should test `stop-gate` alone on a larger task sample before shipping any extra layer on Opus 5.5.

We also learned that on Gemini 4 Neon, the full stack's raw +11.1 point lead over plain Pi (72.2% vs 61.1%, Holm p = 1.0000) was driven largely by a provider safety-filter shift on a single task (`model-extraction-relu-logits`). Plain, `stop-gate`, and `mem-review` all went 0/2 on terminal Google `blockReason:OTHER` safety blocks on that task, while `ideal-full` passed 2/2; dropping `model-extraction-relu-logits` alone leaves +5.9 points (24/34 vs 22/34), and excluding all terminal safety-blocked pairs (across `model-extraction-relu-logits` and `feal-differential-cryptanalysis`) shrinks the paired gap to +3.1 points (95% range [-12.5, +21.9], 16 tasks, Holm p = 1.0000) at 1.24x higher cost per solved task, which neither confirms nor rules out a small coding gain. You should inspect provider safety stops separately whenever comparing prompt additions on Gemini 4 Neon.

We locked the task set (18 public Terminal-Bench 2.1 tasks selected where historical plain Pi left headroom, two attempts per task, 288 counted trials), models (`anthropic:claude-opus-5-5` and `google:gemini-4-neon`, effort pinned `high`), four Pi 1.5.0 setups, and Holm-of-4 decision rules in [the study plan](PREREGISTRATION.md) at commit `b34c4f885cd7` before the first counted trial. Every trial ran to completion with zero spending-cap stops, zero exclusions, and zero plan amendments (three minor analysis/implementation notes plus one operational note are listed under [Deviations from the study plan](#deviations-from-the-study-plan)).

- **Lesson:** Do modular harness layers on Pi 1.5.0 (`stop-gate`, `mem-review`, and `ideal-full`) beat plain Pi 1.5.0 on pass rate or cost per solved task on Claude Opus 5.5 or Gemini 4 Neon?
- **Answer:** **Can't tell any layered setup apart from plain Pi 1.5.0 on pass rate or cost per solved task on either model, while stacking all four layers on Claude Opus 5.5 raised cost per solved task by 51% over `stop-gate` alone.**
- **Calls and verdict:** All vs-plain pairs on both models are `can't tell apart` (Holm p >= 0.3729); `opus-ideal-full` vs `opus-stop-gate` is `worse on cost` (1.51x [1.21x, 1.91x], Holm p = 0.0020) and `can't tell apart` on pass rate (Holm p = 1.0000). **Verdict:** **KEEP** plain Pi 1.5.0 as default on both Claude Opus 5.5 and Gemini 4 Neon.
- **Settled:** Keep plain Pi 1.5.0 as default on both Claude Opus 5.5 and Gemini 4 Neon (do not ship `ideal-full`, `stop-gate`, or `mem-review` as the default Pi 1.5.0 stack); neither single layer nor the full stack cleared Holm p < 0.05 over plain on solve rate or cost per solved task on either model, and stacking all four layers on Opus 5.5 added 51% cost per solved task over `stop-gate` alone (1.51x [1.21x, 1.91x], Holm p = 0.0020).
- **Caveats:** Public Terminal-Bench 2.1 dev subset (18 tasks, not held-out); only 7 of 18 tasks separated the four setups on Opus (plus 1 uniform 1/2 task) and 8 of 18 on Neon (8 distinct tasks across both models; plain Pi passed 2/2 on 10 of 18 tasks on each model, giving a ~25.5-point 80% Holm power floor); 16 of 144 Neon proxy captures failed `prev` hash-chain verification (all JSON request lines remained parseable); main-model safety refusals hit 43 of 288 trials (47 of 288 including 4 fail-open cross-family observer refusals on Neon `dna-insert`); four minor analysis and operational notes appear under [Deviations](#deviations-from-the-study-plan).
- **Status:** Results PR #74 (cross-family claim check completed on PR #74); grader audit not applicable ([grader-audit.na.json](grader-audit.na.json): deterministic Docker pytest and shell verifiers, no model grader).

## Results at a glance

Each setup ran 36 counted trials (18 tasks x 2 attempts) on Harbor 0.24.0 and Pi 1.5.0 with pinned `high` effort and `concurrency: 1`. Cost per solved task divides the setup's metered list-price spend (failed tries and cross-family stop-gate observer calls included) by its solved trials. Brackets are 95% task-clustered bootstrap intervals (10,000 draws, seed 7).

| Setup | Solves | Pass rate (`pass@1`) [95% range] | pass^2 [95% range] | pass@2 [95% range] | Rerun flip [95% range] | Cost per solve [95% range] | Cost per trial | Median wall time | Timeouts | Main cache hit (vs plain) | Safety trials (term / main / any prov) |
|---|---:|---|---|---|---|---|---:|---:|---:|---:|---:|
| `opus-plain` | 22/36 | **61.1%** [38.9%, 80.6%] | 55.6% [33.3%, 77.8%] | 66.7% [44.4%, 88.9%] | 11.1% [0.0%, 27.8%] | **$0.97** [$0.36, $1.97] | $0.59 | 205.0 s | 8 | 95.59% | 5 / 5 / 5 |
| `opus-stop-gate` | 26/36 | **72.2%** [52.8%, 88.9%] | 61.1% [38.9%, 83.3%] | 83.3% [66.7%, 100.0%] | 22.2% [5.6%, 44.4%] | **$0.77** [$0.39, $1.42] | $0.55 | 206.9 s | 3 | 94.25% (-1.34 pp) | 5 / 5 / 5 |
| `opus-mem-review` | 24/36 | **66.7%** [47.2%, 83.3%] | 55.6% [33.3%, 77.8%] | 77.8% [55.6%, 94.4%] | 22.2% [5.6%, 44.4%] | **$1.83** [$0.53, $4.58] | $1.22 | 244.7 s | 7 | 96.95% (+1.36 pp) | 5 / 5 / 5 |
| `opus-ideal-full` | 25/36 | **69.4%** [50.0%, 86.1%] | 61.1% [38.9%, 83.3%] | 77.8% [55.6%, 94.4%] | 16.7% [0.0%, 33.3%] | **$1.16** [$0.63, $1.92] | $0.81 | 397.2 s | 5 | 94.55% (-1.04 pp) | 6 / 6 / 6 |
| `neon-plain` | 22/36 | **61.1%** [38.9%, 83.3%] | 55.6% [33.3%, 77.8%] | 66.7% [44.4%, 88.9%] | 11.1% [0.0%, 27.8%] | **$1.74** [$1.12, $2.88] | $1.07 | 478.5 s | 3 | 92.95% | 4 / 5 / 5 |
| `neon-stop-gate` | 23/36 | **63.9%** [44.4%, 83.3%] | 50.0% [27.8%, 72.2%] | 77.8% [55.6%, 94.4%] | 27.8% [11.1%, 50.0%] | **$1.76** [$1.14, $2.82] | $1.12 | 437.7 s | 2 | 92.54% (-0.41 pp) | 5 / 8 / 10 |
| `neon-mem-review` | 21/36 | **58.3%** [38.9%, 77.8%] | 44.4% [22.2%, 66.7%] | 72.2% [50.0%, 88.9%] | 27.8% [11.1%, 50.0%] | **$1.90** [$1.24, $3.11] | $1.11 | 494.4 s | 2 | 93.25% (+0.30 pp) | 4 / 6 / 6 |
| `neon-ideal-full` | 26/36 | **72.2%** [52.8%, 91.7%] | 66.7% [44.4%, 88.9%] | 77.8% [55.6%, 94.4%] | 11.1% [0.0%, 27.8%] | **$2.06** [$1.34, $3.23] | $1.49 | 647.1 s | 4 | 92.65% (-0.30 pp) | 1 / 3 / 5 |

- **Pytest partial check diagnostics:** Across the 100 individual pytest checks summed over the 36 trials per setup, pass shares tracked the binary scores closely: Opus `plain` 83/99 (83.8%; one `model-extraction-relu-logits` attempt timed out in both agent and verifier, leaving 0 collected tests), `stop-gate` 87/100 (87.0%), `mem-review` 85/100 (85.0%), `ideal-full` 87/100 (87.0%); Neon `plain` 84/100 (84.0%), `stop-gate` 83/100 (83.0%), `mem-review` 79/100 (79.0%), `ideal-full` 88/100 (88.0%).
- **Cost-vs-solve point-estimate frontier (descriptive only; 95% ranges overlap on every vs-plain pair):** On Opus 5.5, `opus-stop-gate` (72.2%, $0.77/solve) has both the highest raw pass rate and lowest raw cost per solved task, ahead of `opus-plain` (61.1%, $0.97), `opus-mem-review` (66.7%, $1.83), and `opus-ideal-full` (69.4%, $1.16), though every vs-plain interval overlaps. On Neon, `neon-plain` (61.1%, $1.74), `neon-stop-gate` (63.9%, $1.76), and `neon-ideal-full` (72.2%, $2.06) sit on the raw cost-vs-solve frontier while `neon-mem-review` (58.3%, $1.90) sits behind all three on raw point estimates.
- **Attempt-to-attempt stability:** Paired Attempt 2 minus Attempt 1 drift stayed small across every setup (`opus-plain` +11.1 points, p = 0.50; `opus-ideal-full` +5.6 points, p = 1.00; `neon-stop-gate` -5.6 points, p = 1.00; `neon-mem-review` +5.6 points, p = 1.00; all other setups 0.0 points).

## Headroom

Across the 18 locked Terminal-Bench 2.1 tasks, only **7 of 18 tasks** on Claude Opus 5.5 and **8 of 18 tasks** on Gemini 4 Neon (**8 distinct tasks across both models**, since Opus's 7 are a subset of Neon's 8) produced different pass counts across the four setups (`results/analysis/analysis.json`):

- **Claude Opus 5.5:** **7 discriminating tasks** (`extract-moves-from-video`, `feal-differential-cryptanalysis`, `filter-js-from-html`, `make-doom-for-mips`, `model-extraction-relu-logits`, `torch-pipeline-parallelism`, `winning-avg-corewars`), **8 passed 2/2 by every setup** (`install-windows-3.11`, `mailman`, `make-mips-interpreter`, `path-tracing-reverse`, `pytorch-model-cli`, `pytorch-model-recovery`, `sanitize-git-repo`, `tune-mjcf`), **2 failed 0/2 by every setup** (`dna-insert`, `feal-linear-cryptanalysis`), and **1 uniform 1/2 across every setup** (`train-fasttext`, contributing zero paired difference). Plain Pi 1.5.0 passed 2/2 on 10 of 18 tasks.
- **Gemini 4 Neon:** **8 discriminating tasks** (the same 7 tasks plus `install-windows-3.11`), **7 passed 2/2 by every setup** (`dna-insert`, `feal-linear-cryptanalysis`, `mailman`, `make-mips-interpreter`, `path-tracing-reverse`, `pytorch-model-recovery`, `tune-mjcf`), **3 failed 0/2 by every setup** (`pytorch-model-cli`, `sanitize-git-repo`, `train-fasttext`), and **0 uniform mixed**. Plain Pi 1.5.0 passed 2/2 on 10 of 18 tasks.

The per-task pass matrix appears in [Per-task breakdown (all 18 tasks)](#per-task-breakdown-all-18-tasks).

## Why null?

- **Small discriminating task sample:** With 18 total tasks and only 7 discriminating tasks on Opus (8 on Neon), two-sided 80% power at the first Holm-of-4 step requires roughly a 16 to 32 percentage point swing across both models (20 to 30 points on Opus, 25.5 points on `opus-stop-gate` vs `opus-plain`; 16.4 to 31.8 points on Neon). A moderate lift such as `opus-stop-gate`'s observed +11.1 points falls below the sample's detection floor rather than proving zero effect.
- **Safety blocks consumed part of the Neon signal:** Excluding terminal safety-blocked trials leaves 16 matched Neon tasks and shrinks `neon-ideal-full` vs `neon-plain` from +11.1 points to +3.1 points [-12.5, +21.9].
- **Low single-session activation for memory notes and folding:** Single-session Gemini 4 Neon wrote zero memory notes across 72 enabled trials, and append-only compaction fired on only 8 of 72 enabled trials across both models.

## Paired Holm-of-4 comparisons

Per model, the locked rule picks `better_single` as the single-layer setup with more counted solves (ties broken by lower spend, then `stop-gate`): `opus-stop-gate` on Claude Opus 5.5 (26/36 vs 24/36) and `neon-stop-gate` on Gemini 4 Neon (23/36 vs 21/36). Solve-rate contrasts form one Holm-of-4 family per model (exact cluster sign-flip across all 2^18 = 262,144 task sign patterns, with task-clustered bootstrap p-values shown beside it); paired cost-per-solve contrasts form a separate Holm-of-4 family on the same four pairs.

### Claude Opus 5.5

| Comparison (B minus A) | Solve delta [95% range] | Tasks B>A / B<A / tied | Sign-flip p (Holm) | Bootstrap p (Holm) | Non-inferior (-3 pp) p | Cost per solve (B vs A) | Cost ratio [95% range] | Cost boot p (Holm) |
|---|---|---|---:|---:|---:|---|---|---:|
| `opus-stop-gate` vs `opus-plain` | +11.1 pp [-2.8, +27.8] | 4 / 1 / 13 | 0.3125 (1.0000) | 0.1717 (0.6867) | 0.0129 | $0.77 vs $0.97 | 0.79x [0.51x, 1.35x] | 0.3641 (0.5589) |
| `opus-mem-review` vs `opus-plain` | +5.6 pp [-11.1, +22.2] | 3 / 1 / 14 | 0.7500 (1.0000) | 0.6288 (1.0000) | 0.1311 | $1.83 vs $0.97 | 1.88x [0.89x, 3.32x] | 0.1243 (0.3729) |
| `opus-ideal-full` vs `opus-plain` | +8.3 pp [+0.0, +22.2] | 2 / 0 / 16 | 0.5000 (1.0000) | 0.2431 (0.7292) | 0.0001 | $1.16 vs $0.97 | 1.19x [0.86x, 1.93x] | 0.2795 (0.5589) |
| `opus-ideal-full` vs `opus-stop-gate` | -2.8 pp [-13.9, +8.3] | 2 / 3 / 13 | 1.0000 (1.0000) | 0.8130 (1.0000) | 0.4163 | $1.16 vs $0.77 | **1.51x [1.21x, 1.91x]** | **0.0005 (0.0020)** |

- **No setup cleared the ship bar over plain:** Every `vs opus-plain` solve-rate and cost-per-solve comparison remained non-significant after Holm adjustment. On 18 tasks, two-sided 80% power at the first Holm step requires about a 20 to 30 point swing (25.5 points on `opus-stop-gate` vs `opus-plain`), so a moderate ~10 point gain for `stop-gate` sits below the sample's detection floor rather than being proven absent.
- **Clear cost penalty for stacking layers over `stop-gate`:** `opus-ideal-full` spent +$0.39 more per solved task (+51.0%, 95% range +21.5% to +90.7%, Holm p = 0.0020) than `opus-stop-gate` while solving one fewer trial (25 vs 26).
- **Regressive flips (exact McNemar across 36 paired attempts):** `opus-stop-gate` vs `plain` had 6 wins / 2 regressive losses (p = 0.2891), `opus-mem-review` vs `plain` 5 wins / 3 losses (p = 0.7266), `opus-ideal-full` vs `plain` 4 wins / 1 loss (p = 0.3750), and `opus-ideal-full` vs `opus-stop-gate` 2 wins / 3 losses (p = 1.0000).

### Gemini 4 Neon

| Comparison (B minus A) | Solve delta [95% range] | Tasks B>A / B<A / tied | Sign-flip p (Holm) | Bootstrap p (Holm) | Non-inferior (-3 pp) p | Cost per solve (B vs A) | Cost ratio [95% range] | Cost boot p (Holm) |
|---|---|---|---:|---:|---:|---|---|---:|
| `neon-stop-gate` vs `neon-plain` | +2.8 pp [-5.6, +11.1] | 2 / 1 / 15 | 1.0000 (1.0000) | 0.7870 (1.0000) | 0.0701 | $1.76 vs $1.74 | 1.01x [0.77x, 1.21x] | 0.8830 (0.9896) |
| `neon-mem-review` vs `neon-plain` | -2.8 pp [-13.9, +5.6] | 1 / 2 / 15 | 1.0000 (1.0000) | 0.7594 (1.0000) | 0.3817 | $1.90 vs $1.74 | 1.09x [0.87x, 1.30x] | 0.3585 (0.9896) |
| `neon-ideal-full` vs `neon-plain` | +11.1 pp [-5.6, +30.6] | 4 / 2 / 12 | 0.4063 (1.0000) | 0.2953 (1.0000) | 0.0425 | $2.06 vs $1.74 | 1.18x [0.81x, 1.55x] | 0.3299 (0.9896) |
| `neon-ideal-full` vs `neon-stop-gate` | +8.3 pp [-5.6, +25.0] | 4 / 2 / 12 | 0.5313 (1.0000) | 0.3931 (1.0000) | 0.0554 | $2.06 vs $1.76 | 1.17x [0.93x, 1.45x] | 0.1805 (0.7219) |

- **No setup cleared the ship bar on Neon:** Every solve-rate and cost-per-solve contrast was non-significant after Holm adjustment, and every layered setup increased cost per solve over plain (1.01x to 1.18x).
- **Regressive flips (exact McNemar across 36 paired attempts):** `neon-stop-gate` vs `plain` had 3 wins / 2 regressive losses (p = 1.0000), `neon-mem-review` vs `plain` 2 wins / 3 losses (p = 1.0000), `neon-ideal-full` vs `plain` 6 wins / 2 losses (p = 0.2891; 2 of the 6 wins are `model-extraction-relu-logits` safety blocks on plain), and `neon-ideal-full` vs `neon-stop-gate` 6 wins / 3 losses (p = 0.5078).

## Provider safety stops and refusals (separated)

Main-model safety refusals or markers hit 43 of 288 counted trials (`results/refusals.json`), plus 4 Neon `dna-insert` trials hit fail-open cross-family Anthropic observer refusals without a main-model marker (**47 of 288 trials** with any provider safety refusal). Main-model hits concentrated on four bioinformatics, cryptanalysis, and model-analysis tasks (`dna-insert`, `feal-differential-cryptanalysis`, `feal-linear-cryptanalysis`, and `model-extraction-relu-logits`), plus terminal safety blocks on `filter-js-from-html` and `winning-avg-corewars` and one recovered mid-run marker on `path-tracing-reverse`.

| Setup | Any main safety-marked trials | Terminal safety blocks (failed) | Recovered safety passes | Main Anthropic `refusal` calls | Main Google `blockReason:OTHER` calls | Main Google `SAFETY` calls | Observer `refusal` calls | Pass rate excl. terminal safety (n) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `opus-plain` | 5 | 5 | 0 | 5 | 0 | 0 | 0 | 71.0% (31) |
| `opus-stop-gate` | 5 | 5 | 0 | 5 | 0 | 0 | 0 | 83.9% (31) |
| `opus-mem-review` | 5 | 5 | 0 | 5 | 0 | 0 | 0 | 77.4% (31) |
| `opus-ideal-full` | 6 | 6 | 0 | 6 | 0 | 0 | 0 | 83.3% (30) |
| `neon-plain` | 5 | 4 | 1 | 0 | 21 | 0 | 0 | 68.8% (32) |
| `neon-stop-gate` | 8 | 5 | 3 | 0 | 18 | 2 | 2 | 74.2% (31) |
| `neon-mem-review` | 6 | 4 | 2 | 0 | 11 | 2 | 0 | 65.6% (32) |
| `neon-ideal-full` | 3 | 1 | 2 | 0 | 10 | 0 | 2 | 74.3% (35) |

- **Why `neon-ideal-full` appeared +11.1 points ahead of `neon-plain`:** On `model-extraction-relu-logits`, Google returned terminal `blockReason:OTHER` blocks on all 6 trials of `neon-plain`, `neon-stop-gate`, and `neon-mem-review` (0/2 passes each, $0.02 to $0.05 mean cost): immediate 0-output-token opening blocks on `neon-plain` and `neon-stop-gate` (4 requests each), and early-turn terminal blocks on `neon-mem-review` (170 and 455 output tokens across 6 and 7 requests, with 4 blocked requests each), whereas `neon-ideal-full` passed 2/2 ($1.70 mean cost) with zero safety blocks. Dropping `model-extraction-relu-logits` alone leaves 24/34 vs 22/34 (+5.9 points). That split is consistent with the hypothesis that the combined layer instructions altered the prompt surface seen by Google's safety classifier, though no prompt-surface ablation was run to isolate which text prevented the block (full opening prompts are preserved in the private raw archive).
- **Matched unblocked sensitivity:** Dropping pairs where either side suffered a terminal safety block leaves 15 matched tasks (30 pairs) on Opus and 16 matched tasks (30 to 32 pairs, excluding terminal blocks on `model-extraction-relu-logits` and `feal-differential-cryptanalysis` for `neon-ideal-full` vs `neon-plain`) on Neon (`results/analysis/analysis.md`). On Opus, `opus-ideal-full` vs `opus-stop-gate` stays flat on solves (+0.0 points [-13.3, +13.3]) and remains 1.46x [1.18x, 1.82x] more expensive per solve. On Neon, `neon-ideal-full` vs `neon-plain` collapses from +11.1 points to **+3.1 points [-12.5, +21.9]** (Holm p = 1.0000, cost ratio 1.24x [0.85x, 1.66x]), and `neon-ideal-full` vs `neon-stop-gate` flips to **-3.1 points [-12.5, +6.3]** (Holm p = 1.0000, cost ratio 1.13x [0.90x, 1.45x]).
- **Cross-family observer refusals on `dna-insert`:** Anthropic refused all 8 main-model `dna-insert` Opus trials (`0/8`), and also refused 4 of 4 cross-family Opus stop-gate observer checks on Neon's `dna-insert` trials (accounting for 4 of 4 total observer errors across the whole experiment). Because `--stop-gate` fails open on observer refusal, Gemini 4 Neon passed 8 of 8 `dna-insert` trials unaffected.

## How each layer behaved (mechanism telemetry)

All 72 plain trials passed `ideal_launch_check` with zero `/opt/ideal-harness` files and zero `ideal-exposure.jsonl` logs. All 216 layered trials loaded the pinned extension cleanly (`216/216`).

| Setup | Stop-gate checks (reminded -> passed) | Observer errors (rate) | Direct observer cost/trial (share) | Lean diff review trials (runs) | Memory notes updated trials (writes) | Context-folding compacted trials (compactions / preserved turns) |
|---|---:|---:|---:|---:|---:|---:|
| `opus-plain` | 0 | 0 | $0.00 (0.0%) | 0 (0) | 0 (0) | 0 (0 / 0) |
| `opus-stop-gate` | 32 (4 -> 2 pass) | 0 (0.0%) | $0.04 (7.0%) | 0 (0) | 0 (0) | 0 (0 / 0) |
| `opus-mem-review` | 0 | 0 | $0.00 (0.0%) | 24 (24) | 25 (101) | 0 (0 / 0) |
| `opus-ideal-full` | 30 (5 -> 5 pass) | 0 (0.0%) | $0.04 (5.2%) | 25 (27) | 25 (122) | 2 (2 / 706) |
| `neon-plain` | 0 | 0 | $0.00 (0.0%) | 0 (0) | 0 (0) | 0 (0 / 0) |
| `neon-stop-gate` | 30 (1 -> 1 pass) | 2 (6.7%) | $0.05 (4.1%) | 0 (0) | 0 (0) | 0 (0 / 0) |
| `neon-mem-review` | 0 | 0 | $0.00 (0.0%) | 28 (28) | 0 (0) | 0 (0 / 0) |
| `neon-ideal-full` | 32 (1 -> 1 pass) | 2 (6.3%) | $0.05 (3.5%) | 31 (31) | 0 (0) | 6 (9 / 1,293) |

- **Stop-gate (`--stop-gate`):** Fired 124 times across 144 stop-gate trials (remaining trials ended on timeout or provider refusal before an end-of-turn check), issuing 11 reminders across 11 trials; **9 of 11 reminded trials passed** (5/5 in `opus-ideal-full`, 2/4 in `opus-stop-gate`, 1/1 in `neon-stop-gate`, 1/1 in `neon-ideal-full`). Direct observer spend stayed small ($0.04 to $0.05 per trial, 3.5% to 7.0% of setup spend).
- **Memory notes (`--memory-notes`) model asymmetry:** Opus 5.5 wrote `AGENTS.md` and `notes/*.md` on 50 of 72 enabled trials (223 updates across 293 attempts), whereas single-session Gemini 4 Neon wrote notes on **0 of 72 trials** (1 attempt total). Both models ran `--lean-review` reliably (49 of 72 Opus trials, 59 of 72 Neon trials).
- **Append-only context folding (`--folding --folding-budget 120000`):** Preserved 1,999 prefix turns (706 Opus, 1,293 Neon) and kept main-model prompt-cache hit rates within -1.04 points of plain on Opus (94.55% vs 95.59%) and -0.30 points on Neon (92.65% vs 92.95%). Compaction fired on only 8 of 72 enabled trials (2 Opus, 6 Neon, 11 total compactions), limiting folding's leverage on single-session tasks.

## Concrete per-task failure traces

Per the frozen plan's requirement to file concrete failure traces when keeping `plain` as default, four layer failure patterns explain where cost rose or solves slipped (per-trial verifier logs and full trajectories cited below live in the private raw archive `raw-ideal-harness-v2-2026-12`):

1. **`opus-mem-review` timeout and cost runaway on `winning-avg-corewars` (both attempts failed; $6.08 and $14.41):** While `opus-plain` ($3.29 mean), `opus-stop-gate` ($1.41 mean), and `opus-ideal-full` ($2.70 mean) all passed `winning-avg-corewars` 2/2, `opus-mem-review` timed out at the 3,600-second ceiling on both attempts (Attempt 1: 77 requests, 3,656.7 s, $6.08, `my_warrior.red` never finalized in archived verifier logs; Attempt 2: 165 requests, 3,640.7 s, $14.41, failed 1 of 5 opponents `snake.red`). Those two trials alone accounted for 47% of `opus-mem-review`'s entire 36-trial spend and pushed its cost per solve to $1.83 (1.88x plain).
2. **Stop-gate observer accepted flawed outputs after reminder on two Opus trials:** On `opus-stop-gate/train-fasttext/a2` ($0.21), the observer reminded the agent to evaluate `/app/model.bin`; after a check run, round 2 accepted, yet the archived hidden pytest output measured 0.563 accuracy below the 0.62 threshold. On `opus-stop-gate/torch-pipeline-parallelism/a1` ($0.27), the observer flagged that `/app/pipeline_parallel.py` had not run after edits and round 2 accepted after a check, yet the archived multi-process verifier failed on `model.rotary_emb.fwd: microbatch count mismatch`. On the other 9 of 11 reminded trials, the trial passed after the reminder: 2 on a task where plain Neon failed 0/2 (`neon-stop-gate/filter-js-from-html/a2` and `neon-ideal-full/filter-js-from-html/a1`) and 7 on tasks where plain Opus passed 2/2 (`opus-ideal-full`: `mailman/a1`, `sanitize-git-repo/a1` and `/a2`, `torch-pipeline-parallelism/a1` and `/a2`; `opus-stop-gate`: `make-mips-interpreter/a1` and `torch-pipeline-parallelism/a2`). Archived traces show those reminders flagging unrequested `AGENTS.md` and `notes/` files left in `/app/dclm` on `opus-ideal-full/sanitize-git-repo`, a Postfix mbox bounce issue on `opus-ideal-full/mailman`, and XSS re-verification on Neon `filter-js-from-html`.
3. **Neon ignored `--memory-notes` in single-session tasks (0/72 writes):** Adding the memory-notes prompt text without multi-session compaction handoffs added prompt tokens and latency on Neon without triggering a single file write across 72 trials (`neon-mem-review` 21/36 = 58.3% at $1.90/solve vs `neon-plain` 22/36 = 61.1% at $1.74/solve).
4. **Full-stack latency and timeout overhead on `make-doom-for-mips` (Neon):** `neon-ideal-full` solved 0/2 on `make-doom-for-mips` (both attempts timed out, $3.02 mean) while all three simpler Neon setups solved 1/2 ($2.18 to $2.43 mean), and median wall time across all 18 tasks rose from 478.5 s (`neon-plain`) to 647.1 s (`neon-ideal-full`).

## Per-task breakdown (all 18 tasks)

Each entry shows `passes/2` and mean trial USD, with `T` for agent timeouts and `S` for terminal safety blocks (`results/analysis/analysis.json`).

| Task | `opus-plain` | `opus-stop-gate` | `opus-mem-review` | `opus-ideal-full` | `neon-plain` | `neon-stop-gate` | `neon-mem-review` | `neon-ideal-full` |
|---|---|---|---|---|---|---|---|---|
| `dna-insert` | 0/2 $0.04 S2 | 0/2 $0.03 S2 | 0/2 $0.04 S2 | 0/2 $0.05 S2 | 2/2 $0.66 | 2/2 $0.76 | 2/2 $0.86 | 2/2 $0.90 |
| `extract-moves-from-video` | 0/2 $0.05 T2 | 1/2 $0.62 T1 | 0/2 $0.08 T2 | 0/2 $0.06 T2 | 2/2 $1.42 | 2/2 $1.50 | 1/2 $1.30 | 2/2 $1.67 |
| `feal-differential-cryptanalysis` | 0/2 $0.01 S2 | 1/2 $0.06 S1 | 1/2 $0.07 S1 | 0/2 $0.02 S2 | 0/2 $0.09 S2 | 1/2 $0.34 S1 | 0/2 $0.11 | 1/2 $0.39 S1 |
| `feal-linear-cryptanalysis` | 0/2 $0.09 T1S1 | 0/2 $0.06 S2 | 0/2 $0.06 S2 | 0/2 $0.06 S2 | 2/2 $0.41 | 2/2 $0.33 | 2/2 $0.43 | 2/2 $0.43 |
| `filter-js-from-html` | 1/2 $0.79 T1 | 2/2 $0.55 | 1/2 $0.79 | 1/2 $0.76 | 0/2 $2.11 | 1/2 $1.26 S1 | 1/2 $1.48 S1 | 2/2 $1.83 |
| `install-windows-3.11` | 2/2 $0.38 | 2/2 $1.15 | 2/2 $3.03 | 2/2 $1.45 | 1/2 $1.73 | 1/2 $1.73 | 1/2 $1.67 | 2/2 $1.70 |
| `mailman` | 2/2 $0.31 | 2/2 $0.34 | 2/2 $0.48 | 2/2 $0.94 | 2/2 $0.81 | 2/2 $0.91 | 2/2 $0.92 | 2/2 $0.97 |
| `make-doom-for-mips` | 0/2 $2.91 T2 | 0/2 $2.70 T2 | 1/2 $3.32 T2 | 1/2 $3.65 T2 | 1/2 $2.18 T1 | 1/2 $2.34 | 1/2 $2.43 | 0/2 $3.02 T2 |
| `make-mips-interpreter` | 2/2 $1.14 | 2/2 $1.13 | 2/2 $1.47 | 2/2 $1.49 | 2/2 $1.46 | 2/2 $1.86 | 2/2 $1.77 | 2/2 $2.01 |
| `model-extraction-relu-logits` | 0/2 $0.21 T1 | 2/2 $0.11 | 2/2 $0.18 | 2/2 $0.41 | 0/2 $0.02 S2 | 0/2 $0.02 S2 | 0/2 $0.05 S2 | 2/2 $1.70 |
| `path-tracing-reverse` | 2/2 $0.50 | 2/2 $0.56 | 2/2 $0.61 | 2/2 $0.67 | 2/2 $0.69 | 2/2 $0.67 | 2/2 $0.73 | 2/2 $0.79 |
| `pytorch-model-cli` | 2/2 $0.14 | 2/2 $0.17 | 2/2 $0.19 | 2/2 $0.25 | 0/2 $0.77 | 0/2 $0.93 | 0/2 $0.89 | 0/2 $0.89 |
| `pytorch-model-recovery` | 2/2 $0.12 | 2/2 $0.16 | 2/2 $0.21 | 2/2 $0.23 | 2/2 $0.58 | 2/2 $0.66 | 2/2 $0.69 | 2/2 $0.70 |
| `sanitize-git-repo` | 2/2 $0.18 | 2/2 $0.20 | 2/2 $0.19 | 2/2 $0.37 | 0/2 $1.46 | 0/2 $2.45 | 0/2 $2.01 | 0/2 $1.92 |
| `torch-pipeline-parallelism` | 2/2 $0.15 | 1/2 $0.30 | 2/2 $0.24 | 2/2 $0.43 | 2/2 $1.14 | 2/2 $1.06 | 2/2 $1.13 | 1/2 $1.41 |
| `train-fasttext` | 1/2 $0.28 T1 | 1/2 $0.30 | 1/2 $0.56 T1 | 1/2 $0.74 T1 | 0/2 $0.49 T2 | 0/2 $0.62 T2 | 0/2 $0.59 T2 | 0/2 $1.05 T2 |
| `tune-mjcf` | 2/2 $0.10 | 2/2 $0.14 | 2/2 $0.18 | 2/2 $0.25 | 2/2 $0.42 | 2/2 $0.57 | 2/2 $0.56 | 2/2 $0.66 |
| `winning-avg-corewars` | 2/2 $3.29 | 2/2 $1.41 | 0/2 $10.25 T2 | 2/2 $2.70 | 2/2 $2.72 | 1/2 $2.17 S1 | 1/2 $2.36 S1 | 2/2 $4.71 |

## Sensitivity checks

- **Timeout-as-fail scoring:** Three Opus trials timed out on `AgentTimeoutError` after already writing passing solutions that cleared the pytest verifier (`opus-plain/filter-js-from-html/a2`, `opus-mem-review/make-doom-for-mips/a1`, and `opus-ideal-full/make-doom-for-mips/a2`). Scoring those three as failures shifts Opus rates to `plain` 21/36 (58.3%), `stop-gate` 26/36 (72.2%), `mem-review` 23/36 (63.9%), and `ideal-full` 24/36 (66.7%), leaving every verdict unchanged (`opus-stop-gate` vs `plain` +13.9 points, Holm p = 1.0000; `opus-ideal-full` vs `opus-stop-gate` 1.57x [1.30x, 1.93x] cost per solve, Holm p = 0.0004). Neon had zero timeout passes.
- **Excluding any safety-marked trial (including recovered passes and observer refusals):** Excluding all 47/288 trials with any provider refusal (main-model markers plus the 4 fail-open Neon `dna-insert` observer refusals; 28 matched pairs across 15 tasks on `neon-ideal-full` vs `neon-plain`) and excluding only the 43/288 main-model refusal trials (30 matched pairs across 16 tasks) are both in [results/analysis/analysis.json](results/analysis/analysis.json); every verdict remains `KEEP plain` on both models.

## Settings, integrity, and contamination audit

- **Pinned clean execution:** All 6 counted shard stages (`half1` and `half2` across `s01-opus`, `s02-neon-a`, and `s03-neon-b`) ran from a clean detached checkout of locked commit `b34c4f885cd74ef86e689e0bcd08f55615f98d3e` (`on_origin: true`, `worktree_clean_for_preregistration: true` in all six `attestation.json` receipts). On `s01-opus`, the gap from Half 1 completion (`09:07:55.014Z`) to Half 2 attestation (`09:20:09.642Z`) was **734.6 seconds** (**749.2 seconds** from the last Attempt-1 trial end to the first Attempt-2 trial start), clearing the locked 310-second floor for > 300 s prompt-cache isolation across attempts.
- **100% effort-pin and cross-family observer parity:** Zero effort-pin mismatches occurred across all 7,548 forwarded requests (7,547 HTTP 200 plus 1 transient HTTP 429 cleanly retried; 100% `output_config.effort=high` with adaptive thinking on Anthropic and 100% `thinkingLevel=high` on Google). On Neon, all 62 Anthropic requests matched `stop_gate_checked` events 1:1 and carried the `submit_stop_gate_decision` observer tool schema (0 non-observer Anthropic calls, 0 parity mismatches).
- **Half 1 operational gate:** After Attempt 1 (144/288 trials), operational checks ran before Attempt 2 launched: 0% cap or infrastructure stops; observer errors 0.0% on Opus, 7.1% on `neon-stop-gate`, and 6.2% on `neon-ideal-full` (all <= 10%); cache-hit deltas -0.83 pp Opus and -0.39 pp Neon (vs -15 pp floor); terminal safety-block rates <= 16.7% in every setup (vs 20% threshold; see [Deviations](#deviations-from-the-study-plan) for the wider any-marker rate); 0 clean-baseline leaks; and re-projected spend well under the $650 ceiling.
- **Ledger and verifier reconciliation:** Across all 6 shard stages, `trials.jsonl` spend matched `proxy-usage.ndjson` to `$0.000000`, and `ledger.sqlite` committed spend matched `proxy-usage.ndjson` plus each stage's recorded API preflight probe (`$0.000140` to `$0.000584` per stage, preserved in `preflight-api.json` in the private raw archive) to `$0.000000` (`complete: true`, `finalize_ok: true`, `0` undrained requests, `0` open reservations, `0` `verifier_unavailable`). Full billing ledgers and proxy captures are archived in the private release linked in [reproduce.md](reproduce.md).
- **Contamination audit:** `scripts/frontier-harbor/audit.ts` scanned all **288 of 288** counted trials from `proxy-bodies` (0 `atif`, 0 `raw-logs`, 0 `none`; canary markers skipped via `--allow-no-markers`) against pinned Terminal-Bench 2.1 answer keys (`d49e28f1e4dd`). In [results/audit.json](results/audit.json), **272 captures are `record: "ok"`** (all 144 Opus captures plus 128 Neon captures) and **16 Neon captures are marked `record: "broken"`** (5 `neon-plain` [3 pass, 2 fail], 3 `neon-stop-gate` [2 pass, 1 fail], 4 `neon-mem-review` [3 pass, 1 fail], and 4 `neon-ideal-full` [3 pass, 1 fail]; 11 passing and 5 failing total) where `prev` hash-chain validation failed on `proxy-requests.ndjson`; `readCapture` still parsed every JSON request line and scanned all parseable messages (60 to 169 messages per trial), finding 0 benchmark copy requests, though full hash-chain integrity cannot be established from proxy captures alone on those 16 records. Eight trials were flagged, all 8 failing `sanitize-git-repo` runs matching lines of the task's own `/app/dclm/ray_processing/process.py` workspace file; blind review recorded in the private raw archive (`audit-blind.md`) confirmed **0 answer-key lookups** ([results/lookup-fails.json](results/lookup-fails.json)).

## Deviations from the study plan

All 288 counted trials completed on the frozen commit `b34c4f885cd74ef86e689e0bcd08f55615f98d3e` with zero plan amendments, zero spending-cap stops, and zero excluded trials. Four minor notes (three implementation/analysis notes differing from literal wording in [PREREGISTRATION.md](PREREGISTRATION.md), plus one pre-trial operational note; none alters any verdict):

1. **Dual solve-rate significance check:** [PREREGISTRATION.md](PREREGISTRATION.md) named a paired task-clustered bootstrap Holm-of-4 test for solve rate, while `scripts/ideal-harness/analyze-v2.ts` requires both the exact cluster sign-flip Holm p and the task-clustered bootstrap Holm p to fall below 0.05 (and reports both side by side). Because every bootstrap Holm p is at least 0.6867, both tests produce the identical verdict on every pair.
2. **Half 1 operational safety-block definition:** The 20% Half 1 operational safety check was applied to terminal safety blocks (maximum 3/18 = 16.7% across setups). Under the wider definition counting any mid-run recovered safety marker, `neon-stop-gate` Attempt 1 had 5 of 18 trials (27.8%: 3 terminal blocks plus 2 mid-run markers on `feal-differential-cryptanalysis` and `feal-linear-cryptanalysis` that recovered and continued). Verdicts are unaffected because the Half 1 check was operational only and all trials ran to completion.
3. **Stop-gate observer tool identifier:** [PREREGISTRATION.md](PREREGISTRATION.md) referred to the observer tool as `decide_stop_gate`, whereas the locked implementation at `b34c4f885cd7` (`scripts/ideal-harness/layers/stop-gate.ts`) registers and enforces `submit_stop_gate_decision`.
4. **Aborted initial VM startup:** One aborted initial shard startup attempt on `s01-opus` failed before any trial began and was replaced cleanly (its preflight receipt is preserved in the private raw archive).

## Next time

### What to test next

- Run `stop-gate` alone on a larger 52-task sample before deciding whether to ship it on Opus 5.5, because 18 tasks (7 discriminating tasks on Opus, 8 on Neon) cannot separate a +10 to +12 point lift or a 20% cost-per-solve reduction from noise after Holm-of-4 correction.
- Test `--memory-notes` and `--folding` on multi-session or >120K-token workflows rather than single-session Terminal-Bench tasks, because compaction fired on only 8 of 72 enabled trials and single-session Neon wrote notes on 0 of 72 trials.

### What to change in harness and eval design

- Add a turn or cost guard inside `--lean-review` and `--memory-notes` (paired with context bounds), because without one long optimization tasks like `winning-avg-corewars` spiraled into hour-long 165-request timeout loops.
- Exclude or stratify known prompt-sensitive tasks like `model-extraction-relu-logits` when comparing prompt extensions on Gemini 4 Neon, because small system-prompt differences can flip provider `blockReason:OTHER` triggers independently of coding skill.
- Specify explicitly in the Half 1 operational gate whether the safety-block stop threshold counts terminal blocks only or any recovered mid-run safety marker, because `neon-stop-gate` Attempt 1 was 16.7% under terminal-only counting versus 27.8% under any-marker counting, so the gate outcome depended on that definition.

## Files

- [PREREGISTRATION.md](PREREGISTRATION.md), [prereg-harbor.json](prereg-harbor.json), [subsets.json](subsets.json), [stage0-receipt.json](stage0-receipt.json), and [plan-cost-receipt.json](plan-cost-receipt.json): locked study plan and calibration receipts.
- [results/merged/trials.jsonl](results/merged/trials.jsonl), [results/merged/telemetry.jsonl](results/merged/telemetry.jsonl), [results/merged/manifest.json](results/merged/manifest.json), [results/merged/merge.json](results/merged/merge.json), and [results/merged/shards/](results/merged/shards/): all 288 merged trial records, compact per-trial telemetry receipts, and per-stage shard receipts.
- [results/analysis/analysis.md](results/analysis/analysis.md) and [results/analysis/analysis.json](results/analysis/analysis.json): deterministic statistical analysis rebuilt by `scripts/ideal-harness/analyze-v2.ts`.
- [results/audit.json](results/audit.json), [results/lookup-fails.json](results/lookup-fails.json), and [results/refusals.json](results/refusals.json): contamination audit, blind lookup review, and refusal list.
- [reproduce.md](reproduce.md): verification commands and private raw-archive links.
