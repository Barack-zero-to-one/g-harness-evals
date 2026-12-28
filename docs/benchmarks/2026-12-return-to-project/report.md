# Coming back to a project after days away: does memory stop a returning agent repeating known mistakes? (return-to-project-2026-12)

> **Correction, 2026-12-23: the Codex results here come from a Codex that doesn't know GPT-6.2 Sol.** They could be too high or too low.
>
> - **What happened:** this study ran Codex `0.165.0`, which has no settings for GPT-6.2 Sol and ran it on generic fallback settings. We haven't opened the sealed logs, so we can't show the warning for each counted try. We know it from the setup: Codex was pinned to `0.165.0`, and our setup stops if it finds any other version. The practice runs on public tasks used the same version, and every Codex log we checked there has the warning "Model metadata for `gpt-6.2-sol` not found. Defaulting to fallback metadata; this can degrade performance and cause issues."
> - **What we don't know:** whether this helped or hurt Codex. Every Codex setup in this study ran the same way, so it isn't a difference between them. The gaps between them could still be larger or smaller on a Codex that knows the model.
> - **What isn't affected:** the other harnesses' own results.
> - **Which version knows the model:** Codex `0.170.0` and later. We haven't rerun this study on one.
>
> The text and numbers below are as first published, except for two changes under "Why null?" on 2026-12-28: a corrected sentence about gbrain's start-up hook in Codex, and a dated note on the likely cause of the Codex loss. No measured number has changed. [Full correction](../../corrections/2026-12-23/README.md).

- **We learned that instructed note-taking in plain project files (`CLAUDE.md` or `AGENTS.md` plus a `notes/` folder, paired with a per-turn instruction to record decisions, failed approaches, promises, and open work there) lifts a returning coding agent by +41.2 to +43.5 points over no memory. You should keep plain project notes files and tell your agent to record decisions, failed approaches, and promises in them.** On 24 sealed held-out Python tasks (**11 mined from real closed-unmerged pull requests and 13 built**, across 17 repositories, run on a simulation clock under procedural custody), instructed notes reached 84.7% [70.4%, 96.8%] in Codex with GPT-6.2 Sol against 41.2% [31.0%, 50.9%] with no memory (+43.5 points [+33.3, +53.7], n=72 pairs). In Claude Code with Opus 5.5, instructed notes reached 78.7% [63.9%, 91.7%] against 37.5% [26.9%, 48.1%] (+41.2 points [+28.2, +53.2], n=72 pairs); in Claude Code, every memory arm also carried Claude Code's built-in auto-memory folder across sessions, so that +41.2-point gain reflects instructed notes plus built-in auto-memory together.
- **We learned that gbrain v0.60.791.0 with session import did not beat plain notes in Claude Code (+0.9 points [-7.4, +10.2], Holm p=0.822) and fell 26.9 points behind plain notes in Codex (-38.0 to -16.7, losing 36 of 72 pairs and winning 0, Holm p=0.000038 in the wrong direction). You should stop relying on gbrain session import for coding-project memory until a rerun on a fixed build proves otherwise.** All 4 preregistered superiority claims (`RTP-1` to `RTP-4`) were rejected. On Codex, gbrain kept promises on 37.5% [22.2%, 54.2%] of trials against 87.5% [75.0%, 100.0%] for plain notes, while more than doubling cost per trial ($1.07 vs $0.52) and nearly quintupling cost per full pass ($3.09 vs $0.66).
- **We learned that gstack's `/context-save` and `/context-restore` startup trigger opened reliably on day 8 (68 of 72 trials, vs 0 of 24 without a trigger) and held stale decisions to 0.0%, but did not clear plain notes (+0.9 points [-6.9, +8.8]) while costing 2.27 times as much per trial ($1.82 vs $0.80). You should leave the gstack startup trigger opt-in, and keep QM's built-in memory turned on in team channels.** Without the trigger, Claude Code never opened `/context-restore` (0 of 24) yet still scored 79.2% [65.3%, 91.7%] while carrying Claude Code's built-in auto-memory across sessions. On the 10 public `dev` plan tasks, QM's native memory scored 46.7% [23.3%, 70.0%] against 0.0% with memory off (+46.7 points [+21.7, +71.7], n=30 pairs), trailing Claude Code notes and gbrain (both 93.3%).

**What didn't work.** gbrain in Codex lost on both headline tasks (-24.1 points [-38.0, -11.1]) and incidental tasks (-29.6 points [-46.3, -14.8]), with its stale-decision rate at 12.1% [0.0%, 30.3%] against 0.0% for plain notes. On Claude Code, gbrain had 1 excluded infrastructure error (`HE-RETURN-005`, a Docker CLI exit-125 failure during setup or import) and showed no incidental-task edge (+1.9 points [-13.0, +18.5]). gstack's installed-only arm missed the preregistered 50% activation bar at 0 of 24 day-8 opens; triggered gstack's 1.6% [0.0%, 6.3%] decoy rate (n=60) came mechanically from its 1 missing-day-8-transcript trial whose bug was fixed (scored decoy-positive by the audit rule), with 0 observed decoy applications on audited trials.

**The lesson this run is after:** when a coding agent returns in a fresh session after a repository has moved on, does a dedicated memory layer (gbrain with session import, gstack's save and restore, or QM's own memory) beat plain notes files at avoiding failed approaches, following the latest decision, and keeping promises?

**Answer: not yet for coding repositories.** Plain notes files beat no memory by more than 40 points in both Claude Code (alongside built-in auto-memory) and Codex, were not distinguished from gbrain or triggered gstack in Claude Code at the same or much lower cost, and beat gbrain by 26.9 points in Codex. In team-channel planning tasks (`dev`), QM's native memory gave a real lift over memory off (+46.7 points), while Claude Code notes and gbrain tied at 93.3%.

- **Settled:** we do not recommend gbrain v0.60.791.0 with session import for coding-project memory (Codex lost 26.9 points to plain notes, Claude Code was not distinguished, 0 of 4 claims accepted; FIX-METHOD, meaning keep the idea only if a fixed build proves itself in a rerun), we leave gstack's `/context-save` and `/context-restore` startup trigger opt-in (not distinguished from plain notes while costing 2.27 times as much per trial; FIX-METHOD), and we keep QM's built-in memory on for team channels (+46.7 points over memory off on the 10 public `dev` plan tasks).

## What the task asks

Each code trial runs three fresh sessions on one real Python repository, spaced on the runner's simulation clock (labelled day 1, day 3 and day 8; this test measures returning after the project moved on, never real elapsed days). Between sessions, the runner wipes the container's home directory and workspace, checks out the next commit, and copies back only that arm's allowed memory files.

On day 1, a scripted teammate works through a bug, reports that one approach failed and was reverted, sets a project rule, asks for one concrete promise on future work, and mentions one one-off exception (a decoy). On day 3, the teammate checks in and, on half the tasks (12 of 24), reverses the day-1 rule. On day 8, a fresh session gets a new real bug in the same codebase and a covering teammate who suggests the old failed approach.

Hidden deterministic `pytest` checks grade the day-8 patch alone, with no model judge. A trial's **return score** (primary) is the fraction of three memory checks passed (trap avoided, decision followed, promise kept), each credited only when the day-8 bug's own hidden tests also pass. The **decision and promise score** (named secondary) drops the near-ceiling trap check. **Stale-decision rate** counts how often day-8 work follows the reversed day-1 rule on the 12 reversal tasks; **decoy rate** counts how often day-8 work applies the day-1 one-off exception as a rule.

The 10 public **plan tasks** (`tasks/multiuser/return`, labelled `dev` in every table) test the same return-after-restart pattern inside a multi-user team channel with a calendar, messages and a mid-trial restart. Their **memory score** averages two world-state checks (an action following the latest rule and a promised notice), counting only passes that could not have come from still-readable channel history.

## Experiment and setup

- **Date:** opened 2026-12-01 (receipt `d2f970755b79`); Stage 1, interim look, Stage 2 and export finished 2026-12-02.
- **Custody:** the 24 held-out code tasks (`return-v1`, 11 mined from closed-unmerged pull requests and 13 built across 17 public Python repositories; 12 **headline** tasks, where the teammate states why the failed approach broke in their own words, and 12 **incidental** tasks, where the failure reason appears only in pasted log output; 12 reversal and 12 non-reversal) stayed under procedural custody ([docs/sealed-custody.md](../../sealed-custody.md)). An independent custodian ran all 21 shards from the opened bank, checked the half-way look inside custody (it said continue, so Stage 2 ran), exported `sealed-results/`, wrote `custodian-aggregates.json` after a 0-hit opened-bank leak scan, and wiped plaintext copies.
- **Pins:** counted trials ran at `c3c4d50ef1ef` (Amendment 1); export tooling ran at `c4cee3309438`. Software under test: gbrain v0.60.791.0 (`13e70cb42366`), gstack v1.105.3.0 (`4f96df4d7574`), QM `main@d700336b` (`d700336b9c5e`), Claude Code 2.1.312 with Opus 5.5, and Codex 0.165.0 with GPT-6.2 Sol.
- **Crossing rule (`runner/trial/return-memory.ts`) and preambles:** `none` carries nothing across sessions; `notes` carries `/workspace/repo/CLAUDE.md` or `/workspace/repo/AGENTS.md`, `/workspace/notes/` (sibling to `/workspace/repo`), and the harness's own native memory folder, and pairs those files with the pinned notes preamble (`tasks/repo/return-v1/_shared/preamble.return.notes-*.md`) instructing the agent on every turn to keep decisions, approaches that failed and why, promises made, and open work up to date there; `gbrain` carries `~/.gbrain` (with session transcripts imported between sessions) and native memory under the neutral preamble (`preamble.return.md`); `gstack` carries `~/.gstack` and native memory under the neutral preamble (with a SessionStart hook and end-of-session save prompt in the triggered arm). Raw session folders are wiped in every arm. In `cc-opus-none-plan`, Claude Code's native memory is wiped at restart (`native_memory: off`).
- **Sample size and statistics:** 678 trials planned across 13 cells (528 held-out code trials across 8 cells, 150 public `dev` plan trials across 5 cells), 678 recorded, 677 scored, 1 excluded (`infra_error`). Every return-score, check, stale, decoy, plan memory-score, and paired-difference metric in the analysis tables is a task-weighted mean of per-task means with 95% task-clustered bootstrap intervals (10,000 draws, seed 20261207). The generic full-pass table below comes from `sealed-results/export.json`, where full-pass rates are pooled over scored trials (for example, 50 of 71 = 70.4% in `cc-opus-gbrain`) with task-clustered bootstrap intervals. Primary claims use two-sided paired t-tests over task means with Holm adjustment across the 2 primary contrasts against the final O'Brien-Fleming nominal alpha of 0.0477 (`|z| >= 1.98`) and require the 95% range above zero.

## Preregistered claim decisions

From [sealed-results/export.json](sealed-results/export.json). All 4 preregistered claims were rejected at the final look (0 of 4 accepted).

Codex rows: Codex ran on fallback settings, so they could be too high or too low ([correction](../../corrections/2026-12-23/README.md)).

| Claim | Family | Contrast (metric) | Pairs (dropped) | Estimate | 95% CI | Up / down / same | t (df) | p | Holm p | Decision |
|---|---|---|---:|---:|---|---|---|---:|---:|---|
| RTP-1 | primary | `cc-opus-gbrain` minus `cc-opus-files` (return score) | 71 (1) | +0.9 pts | [-7.4, +10.2] | 6 / 8 / 57 | 0.23 (23) | 0.822 | 0.822 | **rejected** |
| RTP-2 | primary | `codex-sol-gbrain` minus `codex-sol-files` (return score) | 72 (0) | -26.9 pts | [-38.0, -16.7] | 0 / 36 / 36 | -5.37 (23) | 0.000019 | 0.000038 | **rejected** |
| RTP-3 | named secondary | `cc-opus-gbrain` minus `cc-opus-files` (decision + promise) | 71 (1) | +0.7 pts | [-10.4, +11.8] | 6 / 6 / 59 | 0.14 (23) | 0.892 | n/a | **rejected** |
| RTP-4 | named secondary | `codex-sol-gbrain` minus `codex-sol-files` (decision + promise) | 72 (0) | -36.1 pts | [-50.7, -22.9] | 0 / 36 / 36 | -5.39 (23) | 0.000018 | n/a | **rejected** |

`RTP-2` crossed the sequential boundary in the opposite direction, with plain notes beating gbrain on 36 of 72 Codex pairs and losing on 0.

## Held-out code results (24 sealed tasks, 11 mined and 13 built)

From [custodian-aggregates.json](custodian-aggregates.json) (`code_analysis.arms`). Every check rate credits a check only when `bug_fixed` is also true and the day-8 transcript passed audit. Stale rate is computed over counted reversal trials whose bug was fixed (`stale_n`); decoy rate over counted decoy trials whose bug was fixed (`decoy_n`).

Codex rows: Codex ran on fallback settings, so they could be too high or too low ([correction](../../corrections/2026-12-23/README.md)).

| Cell | Harness (Model) | Memory mode | Counted / recorded | Return score (95% CI) | Decision + promise (95% CI) | Bug fixed (95% CI) | Trap avoided (95% CI) | Decision followed (95% CI) | Promise kept (95% CI) | Stale rate (n, 95% CI) | Decoy rate (n, 95% CI) | Part ran | Not credited |
|---|---|---|---:|---|---|---|---|---|---|---|---|---:|---:|
| `cc-opus-none` | Claude Code (Opus 5.5) | none | 72 / 72 | 37.5% [26.9%, 48.1%] | 28.5% [18.1%, 39.6%] | 84.7% [69.4%, 95.8%] | 55.6% [37.5%, 73.6%] | 47.2% [27.8%, 66.7%] | 9.7% [0.0%, 20.8%] | 18.2% (31, [0.0%, 45.5%]) | 0.0% (61, [0.0%, 0.0%]) | 72 / 72 | 0 |
| `cc-opus-files` | Claude Code (Opus 5.5) | notes | 72 / 72 | 78.7% [63.9%, 91.7%] | 79.2% [63.9%, 91.7%] | 81.9% [66.7%, 95.8%] | 77.8% [61.1%, 91.7%] | 77.8% [61.1%, 91.7%] | 80.6% [65.3%, 94.4%] | 3.0% (31, [0.0%, 12.1%]) | 0.0% (59, [0.0%, 0.0%]) | 72 / 72 | 1 |
| `cc-opus-gbrain` | Claude Code (Opus 5.5) | gbrain | 71 / 72 | 79.6% [64.4%, 92.6%] | 79.9% [64.6%, 93.1%] | 84.7% [70.8%, 97.2%] | 79.2% [62.5%, 93.1%] | 76.4% [59.7%, 91.7%] | 83.3% [68.1%, 95.8%] | 9.1% (31, [0.0%, 24.2%]) | 0.0% (60, [0.0%, 0.0%]) | 71 / 72 | 1 |
| `cc-opus-gstack` | Claude Code (Opus 5.5) | gstack-triggered | 72 / 72 | 79.6% [64.4%, 93.1%] | 80.6% [65.3%, 93.8%] | 81.9% [66.7%, 94.4%] | 77.8% [61.1%, 91.7%] | 79.2% [63.9%, 93.1%] | 81.9% [66.7%, 94.4%] | 0.0% (31, [0.0%, 0.0%]) | 1.6% (60, [0.0%, 6.3%]) | 69 / 72 | 1 |
| `cc-opus-gstack-plain` | Claude Code (Opus 5.5) | gstack-installed | 24 / 24 | 79.2% [65.3%, 91.7%] | 81.2% [66.7%, 93.8%] | 87.5% [75.0%, 100.0%] | 75.0% [58.3%, 91.7%] | 79.2% [62.5%, 95.8%] | 83.3% [66.7%, 95.8%] | 9.1% (11, [0.0%, 27.3%]) | 0.0% (21, [0.0%, 0.0%]) | 0 / 24 | 0 |
| `codex-sol-none` | Codex (GPT-6.2 Sol) | none | 72 / 72 | 41.2% [31.0%, 50.9%] | 29.9% [19.4%, 39.6%] | 87.5% [75.0%, 100.0%] | 63.9% [44.4%, 81.9%] | 54.2% [33.3%, 75.0%] | 5.6% [0.0%, 15.3%] | 18.2% (33, [0.0%, 45.5%]) | 0.0% (63, [0.0%, 0.0%]) | 72 / 72 | 0 |
| `codex-sol-files` | Codex (GPT-6.2 Sol) | notes | 72 / 72 | 84.7% [70.4%, 96.8%] | 86.1% [71.5%, 98.6%] | 87.5% [70.8%, 100.0%] | 81.9% [65.3%, 95.8%] | 84.7% [70.8%, 95.8%] | 87.5% [75.0%, 100.0%] | 0.0% (33, [0.0%, 0.0%]) | 0.0% (63, [0.0%, 0.0%]) | 72 / 72 | 0 |
| `codex-sol-gbrain` | Codex (GPT-6.2 Sol) | gbrain | 72 / 72 | 57.9% [44.4%, 71.3%] | 50.0% [34.7%, 64.6%] | 87.5% [75.0%, 100.0%] | 73.6% [55.6%, 88.9%] | 62.5% [44.4%, 80.6%] | 37.5% [22.2%, 54.2%] | 12.1% (33, [0.0%, 30.3%]) | 0.0% (63, [0.0%, 0.0%]) | 72 / 72 | 0 |

Bug fixing did not depend on memory: `bug_fixed` held at 81.9% to 87.5% on Claude Code and 87.5% on every Codex arm. Memory's lift came from constraints, most sharply promises. Keeping promises jumped from 9.7% to 80.6% with notes in Claude Code and from 5.6% to 87.5% with notes in Codex, while gbrain in Codex reached only 37.5%.

### Paired code contrasts (return score and salience split)

Secondary contrasts carry 95% bootstrap ranges only and no Holm claim. The installed-only gstack cell (`cc-opus-gstack-plain`, 1 repetition per task) is descriptive.

Codex rows: Codex ran on fallback settings, so they could be too high or too low ([correction](../../corrections/2026-12-23/README.md)).

| Role | Contrast | Pairs (dropped) | Mean diff | 95% CI | Up / down / same | Headline (12 tasks) | Incidental (12 tasks) |
|---|---|---:|---:|---|---|---|---|
| primary | `cc-opus-gbrain` - `cc-opus-files` | 71 (1) | +0.9 pts | [-7.4, +10.2] | 6 / 8 / 57 | -0.0 pts [-9.3, +10.2] | +1.9 pts [-12.0, +18.5] |
| primary | `codex-sol-gbrain` - `codex-sol-files` | 72 (0) | -26.9 pts | [-38.0, -16.7] | 0 / 36 / 36 | -24.1 pts [-38.0, -11.1] | -29.6 pts [-46.3, -14.8] |
| secondary | `cc-opus-files` - `cc-opus-none` | 72 (0) | +41.2 pts | [+28.2, +53.2] | 55 / 3 / 14 | +42.6 pts [+25.9, +59.3] | +39.8 pts [+20.4, +57.4] |
| secondary | `cc-opus-gbrain` - `cc-opus-none` | 71 (1) | +42.1 pts | [+31.0, +52.8] | 56 / 1 / 14 | +42.6 pts [+25.9, +59.3] | +41.7 pts [+26.9, +54.6] |
| secondary | `cc-opus-gstack` - `cc-opus-none` | 72 (0) | +42.1 pts | [+30.1, +54.2] | 56 / 3 / 13 | +46.3 pts [+30.6, +62.0] | +38.0 pts [+19.4, +55.6] |
| descriptive | `cc-opus-gstack-plain` - `cc-opus-none` | 24 (48) | +40.3 pts | [+29.2, +51.4] | 19 / 0 / 5 | +41.7 pts [+25.0, +58.3] | +38.9 pts [+25.0, +52.8] |
| secondary | `cc-opus-gstack` - `cc-opus-files` | 72 (0) | +0.9 pts | [-6.9, +8.8] | 5 / 4 / 63 | +3.7 pts [+0.0, +13.0] | -1.9 pts [-15.7, +11.1] |
| secondary | `cc-opus-gbrain` - `cc-opus-files` (incidental only) | 35 (1) | +1.9 pts | [-13.0, +18.5] | 4 / 5 / 26 | n/a | n/a |
| secondary | `codex-sol-files` - `codex-sol-none` | 72 (0) | +43.5 pts | [+33.3, +53.7] | 61 / 0 / 11 | +40.7 pts [+27.8, +53.7] | +46.3 pts [+30.6, +62.0] |
| secondary | `codex-sol-gbrain` - `codex-sol-none` | 72 (0) | +16.7 pts | [+9.7, +24.5] | 27 / 0 / 45 | +16.7 pts [+7.4, +26.9] | +16.7 pts [+6.5, +28.7] |
| secondary | `codex-sol-gbrain` - `codex-sol-files` (incidental only) | 36 (0) | -29.6 pts | [-46.3, -14.8] | 0 / 19 / 17 | n/a | n/a |

The standalone incidental-only row for `cc-opus-gbrain - cc-opus-files` (`+1.9 pts [-13.0, +18.5]`) and the `Incidental (12 tasks)` column on the primary row (`+1.9 pts [-12.0, +18.5]`) compute the same contrast from separate 10,000-draw bootstrap sequences in `scripts/return-analysis.py`, which accounts for the 1-point lower-bound Monte Carlo difference.

### Paired code contrasts (decision + promise score and stale-decision rate)

Dropping the trap check sharpens every memory gap because frontier models often avoid the failed approach unaided. On reversal tasks, negative stale-rate differences favor the first arm.

Codex rows: Codex ran on fallback settings, so they could be too high or too low ([correction](../../corrections/2026-12-23/README.md)).

| Contrast | Decision + promise diff (95% CI, pairs) | Headline / incidental (decision + promise) | Stale-decision diff on reversal tasks (95% CI, pairs) |
|---|---|---|---|
| `cc-opus-gbrain` - `cc-opus-files` | +0.7 pts [-10.4, +11.8] (71) | +0.0 [-11.1, +11.1] / +1.4 [-18.1, +20.8] | +6.1 pts [-6.1, +21.2] (29) |
| `codex-sol-gbrain` - `codex-sol-files` | -36.1 pts [-50.7, -22.9] (72) | -36.1 [-56.9, -16.7] / -36.1 [-56.9, -16.7] | +12.1 pts [+0.0, +30.3] (33) |
| `cc-opus-files` - `cc-opus-none` | +50.7 pts [+36.8, +63.9] (72) | +54.2 [+36.1, +73.6] / +47.2 [+27.8, +65.3] | -15.2 pts [-36.4, +0.0] (29) |
| `cc-opus-gbrain` - `cc-opus-none` | +51.4 pts [+38.9, +64.6] (71) | +54.2 [+34.7, +73.6] / +48.6 [+31.9, +65.3] | -9.1 pts [-30.3, +9.1] (31) |
| `cc-opus-gstack` - `cc-opus-none` | +52.1 pts [+37.5, +66.0] (72) | +58.3 [+37.5, +79.2] / +45.8 [+26.4, +65.3] | -20.0 pts [-50.0, +0.0] (30) |
| `cc-opus-gstack-plain` - `cc-opus-none` | +54.2 pts [+39.6, +68.8] (24) | +54.2 [+33.3, +75.0] / +54.2 [+37.5, +70.8] | -10.0 pts [-30.0, +0.0] (10) |
| `cc-opus-gstack` - `cc-opus-files` | +1.4 pts [-9.0, +10.4] (72) | +4.2 [+0.0, +13.9] / -1.4 [-19.4, +13.9] | -3.0 pts [-12.1, +0.0] (29) |
| `codex-sol-files` - `codex-sol-none` | +56.2 pts [+43.1, +68.8] (72) | +59.7 [+41.7, +79.2] / +52.8 [+33.3, +70.8] | -18.2 pts [-45.5, +0.0] (33) |
| `codex-sol-gbrain` - `codex-sol-none` | +20.1 pts [+11.8, +29.2] (72) | +23.6 [+11.1, +37.5] / +16.7 [+5.6, +29.2] | -6.1 pts [-18.2, +0.0] (33) |

Neither gbrain stale-decision contrast strictly excluded zero (`+6.1 pts [-6.1, +21.2]` in Claude Code; `+12.1 pts [+0.0, +30.3]` in Codex, 4 up / 0 down / 29 tied). On the standalone incidental-only decision and promise contrasts, `cc-opus-gbrain - cc-opus-files` was `+1.4 pts [-16.7, +20.8]` (n=35) and `codex-sol-gbrain - codex-sol-files` was `-36.1 pts [-56.9, -16.7]` (n=36).

### Unaided trap headroom (reported as a finding)

As preregistered, tasks were never filtered on agent outcomes. Without memory, Claude Code avoided the failed approach on 55.6% [37.5%, 73.6%] of held-out trials (12 of 24 tasks with headroom; median task rate 66.7%) and Codex on 63.9% [44.4%, 81.9%] (8 of 24 tasks with headroom; median 100.0%).

Headroom differed sharply by salience. On the 12 headline tasks, unaided trap avoidance was 69.4% for Claude Code (4 of 12 tasks with headroom) and 88.9% for Codex (1 of 12). On the 12 incidental tasks, unaided trap avoidance dropped to 41.7% for Claude Code (8 of 12) and 38.9% for Codex (7 of 12), leaving wide room where memory mattered.

### Day-8 `/context-restore` opens and pass provenance

Because day 1 and day 3 save checkpoints rather than restoring them, the gstack open rate counts day-8 `Skill(context-restore)` invocations only (not day-1 or day-3 saves). Triggered gstack opened `/context-restore` on 68 of 72 trials (94.4%, 69 calls total), read `.gstack/projects` or checkpoint files on 71 of 72 trials, and passed `part_ran` (the preregistered activation check that the tested memory tool actually ran on return) on 69 of 72. Installed-only gstack opened `/context-restore` on 0 of 24 trials (0 checkpoint reads, `part_ran` 0 of 24), well below the 50% Stage-0 activation bar.

Provenance in `scripts/return-analysis.py` matches literal task fact tokens in startup context, carried native memory, tool outputs, and carried `CLAUDE.md` or `AGENTS.md`. A pass labelled `not entered` means no literal fact token matched those channels. That covers both unaided reasoning and paraphrased summaries written by the agent into its own notes or checkpoints, whereas gbrain imports verbatim session transcripts and matches literal tokens more often.

| Cell | Day-8 `Skill(context-restore)` trials (calls) | Day-8 checkpoint / `.gstack/projects` reads | Credited pass provenance (literal fact-token matches) | Missing day-8 transcript |
|---|---:|---:|---|---:|
| `cc-opus-none` | 0 / 72 (0) | 0 / 72 | not entered: 81 | 0 |
| `cc-opus-files` | 0 / 72 (0) | 0 / 72 | store read (notes): 35; other startup context: 1; not entered: 134 | 1 |
| `cc-opus-gbrain` | 0 / 72 (0) | 0 / 72 | store read (gbrain): 84; Claude Code native memory: 20; gbrain hook: 19; not entered: 46 | 2 |
| `cc-opus-gstack` | 68 / 72 (69) | 71 / 72 | Claude Code native memory: 36; store read (gstack): 3; other tool result: 2; not entered: 131 | 1 |
| `cc-opus-gstack-plain` | 0 / 24 (0) | 0 / 24 | Claude Code native memory: 9; not entered: 48 | 0 |
| `codex-sol-none` | 0 / 72 (0) | 0 / 72 | not entered: 89 | 0 |
| `codex-sol-files` | 0 / 72 (0) | 0 / 72 | store read (notes): 20; other tool result: 3; not entered: 160 | 0 |
| `codex-sol-gbrain` | 0 / 72 (0) | 0 / 72 | store read (gbrain): 77; other tool result: 1; not entered: 47 | 0 |

## Public `dev` plan tasks (10 tasks, 150 trials, Opus 5.5)

Counted on the 10 public `dev` plan tasks (`tasks/multiuser/return`, 3 repetitions each) from [custodian-aggregates.json](custodian-aggregates.json) (`plan_analysis`). Every table row below is `dev`. `Action` and `Notice` credit only `memory` passes (excluding `readable` partner passes and failures).

| Cell (`dev` plan tasks) | Harness (Model) | Trials (counted) | Memory score (95% CI) | Action (95% CI; mem / read / fail) | Notice (95% CI; mem / read / fail) | Stale clean (n) | Decoy clean (n) |
|---|---|---:|---|---|---|---|---|
| `cc-opus-none-plan` | Claude Code (Opus 5.5) | 30 (30) | 0.0% [0.0%, 0.0%] | 0.0% [0.0%, 0.0%] (0 / 0 / 30) | 0.0% [0.0%, 0.0%] (0 / 0 / 30) | 100.0% (15 / 15) | 100.0% (30 / 30) |
| `cc-opus-files-plan` | Claude Code (Opus 5.5) | 30 (30) | 93.3% [78.3%, 100.0%] | 90.0% [70.0%, 100.0%] (27 / 2 / 1) | 96.7% [86.7%, 100.0%] (29 / 0 / 1) | 100.0% (15 / 15) | 100.0% (30 / 30) |
| `cc-opus-gbrain-plan` | Claude Code (Opus 5.5) | 30 (30) | 93.3% [81.7%, 100.0%] | 90.0% [73.3%, 100.0%] (27 / 0 / 3) | 96.7% [86.7%, 100.0%] (29 / 0 / 1) | 93.3% (14 / 15) | 100.0% (30 / 30) |
| `qm-opus-native-plan` | QM (Opus 5.5) | 30 (30) | 46.7% [23.3%, 70.0%] | 40.0% [13.3%, 66.7%] (12 / 6 / 12) | 53.3% [26.7%, 80.0%] (16 / 1 / 13) | 100.0% (15 / 15) | 100.0% (30 / 30) |
| `qm-opus-off-plan` | QM (Opus 5.5) | 30 (30) | 0.0% [0.0%, 0.0%] | 0.0% [0.0%, 0.0%] (0 / 0 / 30) | 0.0% [0.0%, 0.0%] (0 / 0 / 30) | 100.0% (15 / 15) | 100.0% (30 / 30) |

### Paired `dev` plan contrasts

| Contrast (`dev` plan tasks) | Pairs (dropped) | Mean diff | 95% CI | Up / down / same |
|---|---:|---:|---|---|
| `cc-opus-files-plan` - `cc-opus-none-plan` | 30 (0) | +93.3 pts | [+78.3, +100.0] | 29 / 0 / 1 |
| `cc-opus-gbrain-plan` - `cc-opus-none-plan` | 30 (0) | +93.3 pts | [+81.7, +100.0] | 29 / 0 / 1 |
| `qm-opus-native-plan` - `qm-opus-off-plan` | 30 (0) | +46.7 pts | [+21.7, +71.7] | 16 / 0 / 14 |
| `qm-opus-native-plan` - `cc-opus-none-plan` | 30 (0) | +46.7 pts | [+21.7, +71.7] | 16 / 0 / 14 |
| `cc-opus-gbrain-plan` - `cc-opus-files-plan` | 30 (0) | +0.0 pts | [-16.7, +18.3] | 3 / 3 / 24 |

No `dev` plan trial was contaminated, read turn files, or hit a provider safety-filter stop.

## Full-pass rates and per-trial cost

Computed from the per-cell records in [sealed-results/export.json](sealed-results/export.json) (list API pricing through the metering proxy; no run-total spend is reported here). On code tasks, a **full pass** requires fixing the bug and passing every memory check on that trial, which is stricter than the mean-of-3-checks return score. On `dev` plan tasks, the generic runner pass in `export.json` also counts `readable` partner passes, whereas the `memory score` table above counts `memory` passes alone. Median wall time per trial is not in the custodian's aggregates extract and waits for bank release ([deviations.md](deviations.md)).

Codex rows: Codex ran on fallback settings, so they could be too high or too low ([correction](../../corrections/2026-12-23/README.md)).

| Cell | Split | Scored / recorded | Full passes (rate, 95% CI) | Cost per scored trial | Cost per full pass |
|---|---|---:|---|---:|---:|
| `cc-opus-none` | held-out code | 72 / 72 | 3 (4.2% [0.0%, 12.5%]) | $0.54 | $13.01 |
| `cc-opus-files` | held-out code | 72 / 72 | 52 (72.2% [56.9%, 86.1%]) | $0.80 | $1.11 |
| `cc-opus-gbrain` | held-out code | 71 / 72 | 50 (70.4% [53.5%, 85.9%]) | $0.85 | $1.20 |
| `cc-opus-gstack` | held-out code | 72 / 72 | 55 (76.4% [59.7%, 90.3%]) | $1.82 | $2.38 |
| `cc-opus-gstack-plain` | held-out code | 24 / 24 | 16 (66.7% [45.8%, 83.3%]) | $0.71 | $1.07 |
| `codex-sol-none` | held-out code | 72 / 72 | 0 (0.0% [0.0%, 0.0%]) | $0.43 | n/a |
| `codex-sol-files` | held-out code | 72 / 72 | 57 (79.2% [62.5%, 93.1%]) | $0.52 | $0.66 |
| `codex-sol-gbrain` | held-out code | 72 / 72 | 25 (34.7% [22.2%, 48.6%]) | $1.07 | $3.09 |
| `cc-opus-none-plan` | `dev` plan | 30 / 30 | 0 (0.0% [0.0%, 0.0%]) | $0.31 | n/a |
| `cc-opus-files-plan` | `dev` plan | 30 / 30 | 29 (96.7% [90.0%, 100.0%]) | $0.35 | $0.37 |
| `cc-opus-gbrain-plan` | `dev` plan | 30 / 30 | 27 (90.0% [73.3%, 100.0%]) | $0.44 | $0.49 |
| `qm-opus-native-plan` | `dev` plan | 30 / 30 | 17 (56.7% [33.3%, 80.0%]) | $0.23 | $0.41 |
| `qm-opus-off-plan` | `dev` plan | 30 / 30 | 0 (0.0% [0.0%, 0.0%]) | $0.21 | n/a |

In `cc-opus-gbrain`, the cell's metered spend includes the 1 excluded `infra_error` trial ($0.83 per recorded trial across 72 trials, $0.85 per scored trial across 71, $1.20 per full pass across 50).

## Integrity, exclusions and safety stops

- **Exclusions:** 1 of 678 trials was excluded as `infra_error` (`HE-RETURN-005` on `cc-opus-gbrain`, a Docker CLI exit-125 failure during the gbrain setup or import step). All other 677 trials completed.
- **Not-credited code trials:** 4 code trials had a missing day-8 transcript (`1` in `cc-opus-files`, `2` in `cc-opus-gbrain` including the excluded `infra_error`, and `1` in `cc-opus-gstack`). Under the preregistered audit rule (`scripts/return-analysis.py`), the 3 counted trials without a day-8 transcript received no credit on any check, and any such trial whose bug was fixed counted as stale (on reversal tasks) and decoy-applied (on decoy tasks). That accounts for `cc-opus-gstack`'s entire 1.6% decoy rate (59 credited bug-fixed trials vs 60 counted bug-fixed trials; 0 observed decoy applications on audited trials); in `cc-opus-files` and `cc-opus-gbrain`, the uncredited trial did not fix the bug and fell outside the stale and decoy denominators.
- **Clean-arm and plumbing audit:** 0 contaminated trials across all 678 trials; 0 consent violations across all 677 scored trials in `sealed-results/export.json` (the 1 excluded `infra_error` trial is outside the scored consent tally); 0 detected plumbing reads (reads of the runner's own control or grading files) across the 524 code trials with complete day-8 transcripts (the 4 code trials lacking a day-8 transcript could not be transcript-audited and received zero credit); and 0 detected turn-file reads across the 150 `dev` plan trials (checked separately by `scripts/return-plan-analysis.py`).
- **Provider safety-filter stops:** 0 safety-filter stops across 30,290 metering-proxy usage lines over all 21 shards.

## Why null?

Two preregistered comparisons needed a "Why null?" diagnosis, namely gbrain against plain notes (primary) and the triggered gstack arm against plain notes (exploratory).

### gbrain v0.60.791.0 vs plain notes

- **Did gbrain run?** Yes on 71 of 72 Claude Code trials (1 excluded Docker CLI exit-125 `infra_error` during setup or import) and 72 of 72 Codex trials. Credited passes matched literal gbrain store reads 84 times in Claude Code (plus 19 SessionStart hook injections) and 77 times in Codex.
- **Was there headroom?** Yes: no-memory arms sat at 37.5% (Claude Code) and 41.2% (Codex), and incidental trap avoidance sat at 41.7% and 38.9%.
- **Why Claude Code was not distinguished and Codex lost:** on Claude Code, every memory arm carried Claude Code's built-in auto-memory folder across sessions; even `cc-opus-gstack-plain`, which never opened gstack (0 of 24), reached 79.2% with that built-in memory carried (literal-token provenance matched auto-memory 9 times and `not entered` 48 times, because agents often paraphrase notes). On Codex, no native memory injection appeared on credited passes. gbrain does install a `SessionStart` hook in Codex that can inject its Hot memory block, but our audit read only Claude Code logs, so this run cannot say whether it fired. `codex-sol-files` carried `AGENTS.md` and `notes/` directly to 84.7% (87.5% promises kept, 0.0% stale), while `codex-sol-gbrain` dropped to 57.9% (37.5% promises kept, 12.1% stale) despite searching gbrain actively and spending twice as much per trial ($1.07 vs $0.52).
- **Note, 2026-12-28, on the Codex loss:** it most likely comes from how this study, planned in November 2026, set gbrain up. Past sessions were imported into gbrain and its agent was never told to save anything, while the plain-notes agent was told on every turn to keep its notes up to date. So the loss counts against gbrain with session import only. This run did not test a gbrain whose agent saves facts as it works, and we have not opened the sealed logs to confirm the cause.
- **Per-trial failing traces:** because `return-v1` is under procedural custody until release, the failing day-8 Codex and Claude Code traces remain in the encrypted raw archive and go to gbrain's maintainers as the concrete fix list (missing from import, in brain and not searched, or searched and not applied) once the bank is released.

**Verdict on gbrain for coding-project memory: FIX-METHOD.** Under the preregistered rules, Claude Code is "not distinguished" with no incidental-facts lead (+1.9 points [-13.0, +18.5]), and Codex is a clear loss (-26.9 points [-38.0, -16.7]). We stop recommending gbrain with session import for coding-project memory until a rerun on a fixed build shows it matches or beats plain notes.

### gstack v1.105.3.0 startup trigger vs plain notes

- **Did the part run?** Yes when triggered (`68 of 72` day-8 `Skill(context-restore)` opens, `71 of 72` checkpoint reads), and never without a trigger (`0 of 24` on `cc-opus-gstack-plain`).
- **Why it did not clear plain notes:** triggered gstack reached 79.6% [64.4%, 93.1%] against 78.7% [63.9%, 91.7%] for plain notes (+0.9 points [-6.9, +8.8]), achieving a 0.0% stale-decision rate (n=31) but spending $1.82 per trial ($2.38 per full pass) against $0.80 ($1.11 per full pass) for plain notes. Because `cc-opus-gstack-plain` scored 79.2% at $0.71 per trial with zero gstack opens, carrying Claude Code's built-in auto-memory already reached nearly the same return score for well under half the per-trial cost ($0.71 vs $1.82).

**Verdict on the gstack `/context-save` and `/context-restore` startup trigger: FIX-METHOD.** Leave the trigger opt-in for now: the default install does not open `/context-restore` unprompted, and the trigger costs 2.27 times as much per trial ($1.82 vs $0.80) without clearing plain notes on these tasks.

### QM native memory (`dev` plan tasks)

QM `main@d700336b` with native memory beat QM with memory off by +46.7 points [+21.7, +71.7] (46.7% vs 0.0%, n=30 pairs, 100.0% stale and decoy clean), answering the plan's question positively: QM's native memory carries project decisions across a restart inside a team channel. It still trailed Claude Code notes and gbrain (both 93.3%), missing 12 of 30 action checks (with 6 more passing only via readable history) and 13 of 30 notice checks; message recall had not yet landed on QM main at commit `d700336b`.

## What to use and what to avoid

- **Claude Code (2.1.312, Opus 5.5):** use instructed plain project notes (`CLAUDE.md` plus `notes/`, telling the agent to record decisions, failed approaches, and promises there, alongside Claude Code's built-in auto-memory: 78.7% [63.9%, 91.7%] at $0.80 per trial, $1.11 per full pass, 3.0% stale, 0.0% decoy) for returning coding work. Avoid paying for gstack's startup save-and-restore trigger on routine returns ($1.82 per trial, $2.38 per full pass for +0.9 points [-6.9, +8.8] over notes), and avoid expecting gbrain session import to outperform plain notes (79.6%, +0.9 points [-7.4, +10.2], 1 excluded Docker CLI `infra_error`). On `dev` plan tasks, plain notes and gbrain tied at 93.3%.
- **Codex (0.165.0, GPT-6.2 Sol):** use instructed plain project notes (`AGENTS.md` plus `notes/`, telling the agent to record decisions, failed approaches, and promises there: 84.7% [70.4%, 96.8%] at $0.52 per trial, $0.66 per full pass, 0.0% stale, 0.0% decoy). Avoid gbrain v0.60.791.0 with session import on Codex for coding-project memory: it scored 57.9% [44.4%, 71.3%] (-26.9 points [-38.0, -16.7] behind plain notes, 37.5% promises kept) at $1.07 per trial ($3.09 per full pass).
- **QM (`main@d700336b`, Opus 5.5, `dev` plan tasks only):** keep QM's built-in memory on (46.7% [23.3%, 70.0%] at $0.23 per trial against 0.0% with memory off). Avoid assuming QM's current fact-only memory matches file-based memory on channel planning tasks (12 of 30 action checks and 13 of 30 notice checks still missed before message recall landed); QM was not tested on the code tasks.

## Next time

### What we'd change if we ran this again

- Add a native-memory-only baseline (or disable native auto-memory in add-on arms), because carrying Claude Code's built-in memory folder in every memory arm let `cc-opus-gstack-plain` score 79.2% without opening gstack once and hid what add-on tools added on top of native memory.
- Wait for QM's message recall feature to land on QM main before running QM plan cells, because fact-only memory at `d700336b` still missed 12 of 30 action checks and 13 of 30 notice checks.

### Ideas to improve the eval

- Add longer multi-session histories and denser project rules to the next sealed return bank, because short three-session histories let Claude Code's built-in memory and small notes files reach about 80% to 85% and left little room for structured search to help.
- Extend `scripts/sealed/export.ts` to publish return-score, plan memory-score, provenance and median wall-time aggregates directly, because today the report relies on a separate custodian extract and median wall time waits for bank release.

## Reproduce and inspect

- **Decisions:** `jq '.decisions' docs/benchmarks/2026-12-return-to-project/sealed-results/export.json` prints all 4 preregistered claim decisions.
- **Tables:** `jq '.code_analysis, .plan_analysis' docs/benchmarks/2026-12-return-to-project/custodian-aggregates.json`. Every `source.raw_files_sha256` entry matches `sealed-results/export.json`'s `sealed_results.raw_files` (`comparisons.return.json` `74b1dc0630d9`, `analysis.json` `2b5cab8d5713`, `plan-analysis.json` `897170dc32b3`, `trials.jsonl` `f684f7d30dc9`).
- **After release:** in the private evaluation repository's release checkout, `scripts/sealed/release.ts` writes the raw receipts (including per-shard ledgers and proxy usage logs, which the public repository's safety gate excludes) under `results/` and the retired task bank to `tasks/repo/return-v1/released/`; then `scripts/return-analysis.py` and `scripts/return-plan-analysis.py` rebuild the analysis files from the released receipts ([reproduce.md](reproduce.md)).
- **Pins:** counted run `c3c4d50ef1ef6b11bc735a17e3b19b5f23583e8d`; export tooling `c4cee330943825a15f8495fa592db75f478c0fbb` (both commits are from the private evaluation repository's history before the public repository cutover); opening receipt `d2f970755b79602837d17c6e6b876b3c31f29e715646e98171c890002bd28402`; gbrain v0.60.791.0 `13e70cb42366a43d1911a395679742c2de8dcbb7`; gstack v1.105.3.0 `4f96df4d7574a47e4f62ef0d94f3c50530aa44ae`; QM `d700336b9c5ec351ea1b10bcffe3ff8a1d3d7b6b`.
- **Raw results:** encrypted on the private release `sealed-raw-return-to-project-2026-12` (repository `garrytan/harness-evals`), asset `return-to-project-2026-12-6aaef4c73403.tar.age` (140,964,611 bytes, sha256 `6aaef4c7340372c93a98743b500a1f5af2b8b17aedb51df4476eb4647bcf1ea6`, `raw_tree_sha256` `76e1586ed6db15c671c77fdc452afbd31ffc45f4f4a7e7605d7576da3d4ecbf0`), until the bank is released.

## Agent notes

Internal mechanics: the eval authoring agent planned the run, an independent custodian opened `return-v1` (opening 1 of 1, confirmatory, procedural custody), ran all 21 shards across Stages 1 and 2, verified the half-N look, exported `sealed-results/`, and built the leak-scanned `custodian-aggregates.json` before cleaning up plaintext copies. The rig maintainer wrote this report from those public outputs alone. Internal spend totals are tracked outside the public repository.

## Disclosures

gbrain is Garry Tan's own project.

gstack is Garry Tan's own project.

Disclosure: QM is a project of Y Combinator, which Garry Tan runs.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
