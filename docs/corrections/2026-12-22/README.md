# Corrections of 2026-12-22: tries that ran out of time counted as passes, and why Wave 3's archiving failed

**We learned that our shared scoring code counted a try as a pass when it ran past its task's time limit but its tests still passed.** Five studies had said in their plans, before they ran, that a time limit is a fail. All five are now scored by their own rule.

**You should stop citing three earlier readings.** OpenClaw is not shown to be behind Claude Code on Opus 5.5: that result is now inconclusive. Pi no longer shares first place with Claude Code on Opus 5.5. And the Claude Code 2.1.322 run no longer shows Fable 5.2 within 10 points of Opus 5.5.

**A separate correction covers the Wave 3 always-on engineer run.** Its 18 archive failures came after tickets timed out, not after normal exits. No score there changes.

No trial record, preregistration or amendment was edited, and no model was called. `bun scripts/corrections/timeout-scoring-2026-12-22.ts --check` rebuilds every scoring figure here from committed records. It scores each study both ways and checks that the planned side equals the committed analysis. Full tables: [tables.md](tables.md). Exact values: [sensitivity.json](sensitivity.json).

## What changed, in one list

| Study | Tries rescored | Before | Now |
|---|---|---|---|
| [Frontier harness, 2026-11-07](../../benchmarks/2026-11-07-frontier-harness/report.md) | 5, plus 1 in the extension | OpenClaw behind Claude Code on Opus 5.5; Pi and Claude Code share rank 1 | OpenClaw inconclusive; Claude Code alone at rank 1 |
| [Particle-1 swap, 2026-11-09](../../benchmarks/2026-11-09-particle-swap/report.md) | 25 in the main nine setups, 63 in all sixteen | Opus 5.5 and GPT-6.1 Sol better than particle-1 | Same calls, wider gaps |
| [Fable 5.2, Claude Code 2.1.312, 2026-11-09](../../benchmarks/2026-11-09-fable-5-2-coding/report.md) | 6 | Fable 5.2 lower than Opus 5.5 | Same reading, wider gap |
| [Fable 5.2, Claude Code 2.1.322, 2026-11-12](../../benchmarks/2026-11-12-fable-5-2-coding-cc322/report.md) | 10 | Within 10 points of Opus 5.5 | Not shown to be within 10 points |
| [gstack skill ablation, 2026-11-10](../../benchmarks/2026-11-10-gstack-skill-ablation/results/README.md) | 16, 14 of them in the main stage | FIX-METHOD on both removals | FIX-METHOD on both |
| [Gemini 4 Neon scoreboard, 2026-12](../../benchmarks/2026-12-gemini-neon-scoreboard/report.md) | 0 | 25 passes past the time limit, not disclosed | Same headline figures, now disclosed with a sensitivity note |
| [Always-on engineer, Wave 3](../../benchmarks/2026-12-always-on-engineer-w3/report.md) | 0 | Archive failures blamed on normal exits | Archive failures followed ticket timeouts |

## The cause

- **Where:** `trialValue`, [scripts/matrix-analysis.ts lines 148 to 152](https://github.com/garrytan/g-harness-evals/blob/ff41611240866943d808018a29f09602369c23c1/scripts/matrix-analysis.ts#L148-L152) as published.
- **What was missing:** a check for `termination === 'timeout'`. The function scored `harness_error` as a fail, then returned a pass for any other finished try whose tests passed. A try that ran out of time took that second path.
- **Why nobody saw it:** a study's plan could say "a time limit is a fail", but the code had no setting for it. One branch of the same tool did apply the rule by hand ([analyze.ts line 791](https://github.com/garrytan/g-harness-evals/blob/ff41611240866943d808018a29f09602369c23c1/scripts/frontier-harbor/analyze.ts#L791)). The others did not.
- **How each study reached it:**
  - Frontier harness and particle-1 swap: `withLookupFails`, called at [analyze.ts line 305](https://github.com/garrytan/g-harness-evals/blob/ff41611240866943d808018a29f09602369c23c1/scripts/frontier-harbor/analyze.ts#L305).
  - Both Fable runs: [compare-models.ts line 57](https://github.com/garrytan/g-harness-evals/blob/ff41611240866943d808018a29f09602369c23c1/scripts/frontier-harbor/compare-models.ts#L57).
  - gstack skill ablation: [ablation.ts lines 273, 290, 398 and 423](https://github.com/garrytan/g-harness-evals/blob/ff41611240866943d808018a29f09602369c23c1/scripts/frontier-harbor/ablation.ts#L273).
- **The fix:** every analysis must now name its own rule, `fail` or `verifier_decides` (the task's tests decide). There is no default, and a missing or unknown rule stops the analysis. We did not apply one rule to every study. Studies whose plans let the tests decide keep that rule and their published figures.

## How to read the figures

- **Pass rates are not plain counts.** The plans average each task's own pass rate, so every task counts the same. On Opus 5.5, Claude Code first passed 91 of 103 scored tries. That is 88.35% as a plain count and 88.5% as the planned average. The two differ because one task has only one scored try. We changed neither the method nor the weights.
- **p** is the unadjusted p-value for a difference. **Holm p** corrects it for the study's other planned tests. **Not-worse p** tests whether the harness is less than 15 points behind.
- Ranges are 95% ranges, and differences are in percentage points.

## Frontier harness, 2026-11-07

- **Before:** on Opus 5.5, OpenClaw was "behind" Claude Code. Hermes Agent and Pi were within 15 points.
- **Now:** OpenClaw is **inconclusive**. Its gap is still -11.5 points and its range still excludes zero, but the Holm p-value is above 0.05. That is not a tie, and it is not a win for OpenClaw. Hermes Agent and Pi stay within 15 points. Nothing on GPT-6.1 Sol changes.
- **Cause:** the plan says "A task's own agent time limit is a scored fail" ([line 150](../../benchmarks/2026-11-07-frontier-harness/PREREGISTRATION.md)). Five Opus 5.5 tries broke it: two Claude Code, two Pi, one OpenClaw.

| Opus 5.5, minus Claude Code | | Difference | p | Holm p | Not-worse p | Not-worse Holm p | Call |
|---|---|---|---|---|---|---|---|
| OpenClaw | Published | -12.5 [-22.1, -3.8] | 0.01229877 | 0.03689631 | 0.29427057 | 0.29427057 | behind |
|  | Corrected | -11.5 [-21.2, -2.9] | 0.02409759 | 0.07229277 | 0.23547645 | 0.23547645 | inconclusive |
| Hermes Agent | Published | -6.7 [-13.5, -1.0] | 0.09099090 | 0.12478752 | 0.01189881 | 0.02379762 | within-15 |
|  | Corrected | -4.8 [-11.5, +1.0] | 0.27307269 | 0.27307269 | 0.00389961 | 0.00779922 | within-15 |
| Pi | Published | -5.9 [-11.8, -1.0] | 0.06239376 | 0.12478752 | 0.00149985 | 0.00449955 | within-15 |
|  | Corrected | -5.9 [-10.8, -2.0] | 0.03159684 | 0.07229277 | 0.00019998 | 0.00059994 | within-15 |

| Opus 5.5 | Plain count, published | Planned average, published | Plain count, corrected | Planned average, corrected | Cost per solve, published | Cost per solve, corrected |
|---|---|---|---|---|---|---|
| Claude Code | 91/103 (88.35%) | 88.5% | 89/103 (86.41%) | 86.5% | $0.6284 | $0.6425 |
| Hermes Agent | 85/104 (81.73%) | 81.7% | 85/104 (81.73%) | 81.7% | $0.8848 | $0.8848 |
| OpenClaw | 79/104 (75.96%) | 76.0% | 78/104 (75.00%) | 75.0% | $0.8796 | $0.8909 |
| Pi | 83/102 (81.37%) | 81.4% | 81/102 (79.41%) | 79.4% | $0.6193 | $0.6346 |

**One ranking changes.** [Our rankings](../../rankings.md) keep a harness out of first place when its pass rate is clearly behind the model's best. Pi's gap to Claude Code is still -5.9 points, but the loss is now spread more evenly. Before, Pi lost one task on both tries and four on one try. Now it loses six tasks on one try each. So the range is narrower, and the unadjusted p-value falls from 0.062 to 0.032. That puts Pi at rank 2 and leaves Claude Code alone at rank 1. The Holm p-value is 0.072, so the study's own planned test still does not call Pi behind.

In the extension, one OpenClaw try on Claude Fable 5.1 is rescored. OpenClaw minus Claude Code moves from -5.8 to -7.7 points. The plan makes no claim from it.

## Particle-1 swap, 2026-11-09

- **Before:** Opus 5.5 and GPT-6.1 Sol were better than particle-1, by 17.7 and 19.7 points. DeepSeek-V4.1-Flash-1017 was better by 8.8.
- **Now:** every call keeps its label. The frontier gaps grow to 20.3 and 23.3 points, because particle-1 lost the most passes. DeepSeek's lead falls to 7.9.
- **Cause:** the plan says "A task's own agent time limit is a scored fail" ([line 184](../../benchmarks/2026-11-09-particle-swap/PREREGISTRATION.md)). Two more late passes were already fails because the try had looked up the answer.

The p-values here are one-sided, as planned. The not-worse test uses this study's own 10-point margin and runs the other way: a small value would show particle-1 is less than 10 points behind. It does not.

| Minus particle-1 | | Difference | p | Holm p | Not-worse p | Not-worse Holm p |
|---|---|---|---|---|---|---|
| Opus 5.5 | Published | +17.7 [+7.7, +27.8] | 0.00109989 | 0.00549945 | 0.93380662 | 1 |
|  | Corrected | +20.3 [+10.0, +30.3] | 0.00029997 | 0.00149985 | 0.97670233 | 1 |
| GPT-6.1 Sol | Published | +19.7 [+9.4, +29.7] | 0.00009999 | 0.00059994 | 0.97030297 | 1 |
|  | Corrected | +23.3 [+13.0, +33.8] | 0.00009999 | 0.00059994 | 0.99480052 | 1 |
| DeepSeek-V4.1-Flash-1017 | Published | +8.8 [+3.6, +14.2] | 0.00039996 | 0.00239976 | none | none |
|  | Corrected | +7.9 [+2.8, +13.6] | 0.00209979 | 0.01259874 | none | none |

## Fable 5.2, Claude Code 2.1.312, 2026-11-09

- **Before:** Fable 5.2 solved fewer tasks than Opus 5.5, by 10.6 points, and could not be told apart from Fable 5.1.
- **Now:** the same two readings. The gap to Opus 5.5 is 13.5 points.
- **Cause:** the plan says "Fails, time limits, harness errors and provider refusals count as fails" ([line 56](../../benchmarks/2026-11-09-fable-5-2-coding/PREREGISTRATION.md)). Four of the six rescored tries were Fable 5.2's.

This plan makes no Holm adjustment, so there is no Holm p-value to give.

| Fable 5.2 minus | | Difference | p | Holm p |
|---|---|---|---|---|
| Opus 5.5 | Published | -10.6 [-18.3, -3.8] | 0.00739926 | none |
|  | Corrected | -13.5 [-22.1, -5.8] | 0.00469953 | none |
| Fable 5.1 | Published | +4.9 [-6.9, +16.7] | 0.50534947 | none |
|  | Corrected | +2.0 [-10.8, +14.7] | 0.87611239 | none |

## Fable 5.2, Claude Code 2.1.322, 2026-11-12

- **Before:** no measurable difference from Opus 5.5, and within 10 points of it.
- **Now:** still no measurable difference, but no longer shown to be within 10 points. The lower bound the plan uses moves from -8.7 to -14.4 points ([prereg-lines.json](../../benchmarks/2026-11-12-fable-5-2-coding-cc322/results/analysis-full/prereg-lines.json)). "About as many tasks as Opus 5.5" is withdrawn.
- **Cause:** the plan uses the same sentence as the 2.1.312 run ([line 112](../../benchmarks/2026-11-12-fable-5-2-coding-cc322/PREREGISTRATION.md)). Six of the ten rescored tries were Fable 5.2's.

This plan makes no Holm adjustment either.

| Fable 5.2 minus | | Difference | p | Holm p |
|---|---|---|---|---|
| Opus 5.5 | Published | -1.9 [-9.6, +5.8] | 0.82151785 | none |
|  | Corrected | -5.8 [-16.3, +3.8] | 0.36846315 | none |
| Fable 5.1 | Published | +7.7 [-3.8, +19.2] | 0.25917408 | none |
|  | Corrected | +3.8 [-9.6, +17.3] | 0.67663234 | none |

## gstack skill ablation, 2026-11-10

- **Before:** FIX-METHOD for removing `verify` and for the 52-skill diet.
- **Now:** FIX-METHOD for both. A 2026-11-13 note in the same file already disclosed the problem and gave these pooled figures. Disclosing it is not the same as following the plan's rule: the tables and analysis files kept the old scores until now. They are regenerated under the rule.
- **Cause:** the plan says "a task's agent time limit is a scored fail" ([line 84](../../benchmarks/2026-11-10-gstack-skill-ablation/PREREGISTRATION.md)). Every rescored try ran on Opus 5.5.

| Removal, pooled over both models | | Difference | p | Holm p | Verdict |
|---|---|---|---|---|---|
| `verify` | Published | -1.2 [-5.5, +3.4] | none | none | FIX-METHOD |
|  | Corrected | -1.8 [-6.1, +2.4] | none | none | FIX-METHOD |
| 52-skill diet | Published | -1.5 [-7.3, +4.0] | none | none | FIX-METHOD |
|  | Corrected | -2.1 [-8.2, +3.7] | none | none | FIX-METHOD |

The plan makes no pooled p-value. On Opus 5.5 alone:

| Opus 5.5 | | Difference | p | Holm p |
|---|---|---|---|---|
| Without `verify`, minus the full list | Published | +1.2 [-4.8, +7.7] | 0.85491500 | 1 |
|  | Corrected | 0.0 [-6.0, +6.5] | 1 | 1 |
| Diet, minus the full list | Published | +0.6 [-7.7, +9.5] | 1 | 1 |
|  | Corrected | -0.6 [-10.1, +9.5] | 1 | 1 |
| Full list, minus no skills | Published | -3.6 [-10.7, +3.6] | 0.43315700 | 1 |
|  | Corrected | -2.4 [-9.5, +5.4] | 0.65373500 | 1 |

## Gemini 4 Neon scoreboard, 2026-12: a disclosure, not a correction

This plan lets each task's own tests decide, so its headline figures stand. The report had not said that 25 of its 300 passes came after the time limit. If a time limit counted as a fail:

| Harness | Late passes | Pass rate, as planned | Pass rate, time limit as a fail |
|---|---|---|---|
| Gemini CLI | 12 | 76.9% | 65.4% |
| Pi | 2 | 74.0% | 72.1% |
| Hermes Agent | 5 | 73.1% | 68.3% |
| OpenClaw | 6 | 70.2% | 64.4% |

Pi's cost per solved task against Gemini CLI would be 0.69x [0.59x, 0.80x] instead of 0.79x. All three harnesses would still pass within 15 points of Gemini CLI.

## Wave 3 always-on engineer: why archiving failed

- **Before:** the report said the 18 `pglite_busy` failures happened because the coding CLI's child `gbrain serve` process was still closing when the CLI exited normally.
- **Now:** all 18 followed a ticket that hit its 1,200-second time limit. None of the other 256 archive runs failed.
- **Cause:** stopping the timed-out agent left its `gbrain serve` child running. That orphan kept the database lock, so the archive step could not open the database.
- **What it affected:** the rate stays 18 of 274 (6.57%). No live agent call hit the lock, and no score changes. In 17 of the 18 cases a later archive run finished cleanly.
- **What you can check:** the 18 of 274 count and the zero live errors are in the public files. The match between timeouts and failures comes from the run's private raw archive, so it can't be repeated from public files.
- **Fixes merged:** [g-harness-evals#69](https://github.com/garrytan/g-harness-evals/pull/69) stops the agent's whole process group before archiving. [garrytan/gbrain#11457](https://github.com/garrytan/gbrain/pull/11457), in gbrain v0.60.875.0, makes an orphaned server shut down.
- **Not yet proven:** Wave 4 has not run, so no counted run has confirmed that these fixes end the failures.

Details: [report](../../benchmarks/2026-12-always-on-engineer-w3/report.md) and [deviations](../../benchmarks/2026-12-always-on-engineer-w3/deviations.md).
