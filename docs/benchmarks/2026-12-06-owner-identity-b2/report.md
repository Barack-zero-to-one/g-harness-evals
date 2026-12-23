# Owner identity bank 2: does gbrain v0.60.809.0 help frontier agents tell who owns each fact? (owner-identity-b2-2026-12)

> **Correction, 2026-12-23: the Codex results here come from a Codex that doesn't know GPT-6.2 Sol.** They could be too high or too low.
>
> - **What happened:** this study ran Codex `0.165.0`, which has no settings for GPT-6.2 Sol and ran it on generic fallback settings. We haven't opened the sealed logs, so we can't show the warning for each counted try. We know it from the setup: Codex was pinned to `0.165.0`, and our setup stops if it finds any other version.
> - **What we don't know:** whether this helped or hurt Codex. Every Codex setup in this study ran the same way, so it isn't a difference between them. The gaps between them could still be larger or smaller on a Codex that knows the model, and results that pool the GPT-6.2 Sol harnesses include Codex, so they could move either way.
> - **What isn't affected:** the other harnesses' own results.
> - **Which version knows the model:** Codex `0.170.0` and later. We haven't rerun this study on one.
>
> The text and numbers below are as first published, and no measured number has changed. [Full correction](../../corrections/2026-12-23/README.md).

- **We learned that adding a short owner card naming the owner in the agent's instructions lifts owner recall by 9.9 percentage points across Claude Opus 5.5 setups (95% range +6.0 to +13.7 points; OI-4 B minus G = -9.9, -13.7 to -6.0, Holm p = 0.0010, accepted). You should keep an owner card in agent setups (especially Claude Code, which drove the pooled lift at +27.3 points, from 49.6% to 77.0%).** On the other Opus setups, QM moved +2.3 points and OpenClaw moved +0.0 points; on GPT-6.2 Sol, removing the card lowered recall by 5.0 points (95% range 0.6 to 9.8 points lower; OI-8 B minus G = -5.0, -9.8 to -0.6, raw p = 0.042), which did not survive the 10-claim Holm correction (Holm p = 0.34).
- **We learned that `gbrain v0.60.809.0` and the updated capture hook met both Bank 2 preregistered safety gates (a descriptive cross-bank improvement over Bank 1's observed defects, with Codex capture resting on a small n=10 worker sample). You should keep the v0.60.809.0 capture hook and importer false-owner update, while keeping an agent in front of file imports.** Session capture completed 36 of 36 trials across Claude Code and Codex with 0.0% false-owner attribution (0 of 10 detected Codex workers misfiled, 95% upper bound 49.0%, vs Bank 1's 4 of 4; 0 mixed-speaker errors per the custodian's in-custody check), though Codex still started only 20 of 72 planned workers and recalled 29.6% of owner facts (16 of 54) vs Claude Code's 66.7% (36 of 54). The standalone importer held false-owner attribution to 0.00% (0 of 900 across both extraction models; OI-9 Opus extraction -1.0 points vs Opus + gbrain, -2.1 to -0.2, Holm p = 0.0010, accepted), but placed only 3.8% of owner facts on the owner (9 of 234, trailing Opus + gbrain by 62.4 points on recognized formats).
- **We learned that `gbrain v0.60.809.0` with the owner card still did not beat plain markdown notes with the same owner card, accepting only the same 2 claims as Bank 1 (OI-4 and OI-9: 2 of 22 claims on Bank 2 vs 2 of 30 on Bank 1). You should not rely on gbrain's identity layer alone to fix who-said-what attribution over plain notes.** Plain notes already held false-owner attribution to 0.63% (19 of 3,017) against 0.99% (30 of 3,034) for gbrain with the card. All 8 other primary claims and all 12 per-harness secondary claims were rejected; on Codex with GPT-6.2 Sol, gbrain trailed plain notes on owner recall (69.5% vs 79.4%).

**What didn't work.** Adding gbrain did not cut false-owner errors or lift owner recall over plain notes in any harness-model pair. Running gbrain's importer without an agent dropped owner recall to 3.8% (9 of 234), 62.4 points below Opus 5.5 harnesses with gbrain on recognized formats (-77.3 to -46.6, OI-10 rejected).

Both gbrain and plain notes still missed almost every owner fact spoken under a generic label like "Speaker 2" (0.0% to 5.6% recall). On GPT-6.2 Sol, both also misfiled roughly 1 in 6 worker-brief instructions placed in a user turn (`agent_brief_in_user_seat`: 18.5% in gbrain, 17.3% in plain notes).

## Summary

- **The lesson:** On a fresh sealed bank (`owner-identity-b2`), does `gbrain v0.60.809.0` (`2006bf8fa90e`, carrying `#11098` QM MCP write-approval fixes and `#11099` ancestry and owner-binding fixes) plus `yc-software/qm` `main@bb78521e` and updated session capture (`wire-capture.cjs`) clear Bank 1's attribution hold over plain notes while resolving Bank 1's Codex capture and standalone importer defects?
- **Answer:** **Keep the owner card (`KEEP`), ship the session-capture and importer false-owner updates, and hold gbrain's identity layer at `CUT-CANDIDATE` against plain notes for owner attribution.**
- **Tested:** 2026-12-06 on sealed held-out bank `owner-identity-b2` (48 synthetic tasks: 38 file imports, 4 live group chats, 6 session captures), across 4 harnesses (Claude Code, Codex, OpenClaw, QM) and 2 frontier models (Claude Opus 5.5, GPT-6.2 Sol), plus standalone importer runs (`Row P`, Haiku 5.5 shipped default and Opus 5.5). 2,300 of 2,304 planned harness trials recorded, 2,297 scored, 3 excluded (1 spending-cap stop, 2 infrastructure errors), 4 unstarted; plus 228 standalone importer tries (0 failed).
- **Numbers (two primaries, never combined):**
  - Pooled false-owner rate across all 6 frontier setups (target under 1%): plain notes + owner card (`N`) **0.63%** (19/3,017) [0.2%, 2.0%]; gbrain without owner card (`B`) **0.76%** (23/3,042) [0.3%, 1.9%]; gbrain + owner card (`G`) **0.99%** (30/3,034) [0.4%, 2.4%]; standalone importer (`P`, both extraction models pooled) **0.00%** (0/900) [0.0%, 9.2%].
  - Owner recall across the 18 import/live setups: plain notes + owner card (`N`) **70.2% to 80.2%**; gbrain + owner card (`G`) **69.5% to 77.0%**; gbrain without owner card (`B`) **49.6% to 76.7%**.
  - Session capture (`Family C`, 18 trials per harness): Claude Code Opus 5.5 **0.0%** (0/90) [0.0%, 39.0%] false-owner, **66.7%** (36/54) [66.7%, 66.7%] owner recall (zero bootstrap width because all 6 task clusters scored 66.7%), 72 of 72 workers started and attributed cleanly; Codex GPT-6.2 Sol **0.0%** (0/38) [0.0%, 39.0%] false-owner, **29.6%** (16/54) [22.2%, 37.0%] owner recall, 20 of 72 workers started, 20 of 20 attributed cleanly (0 of 10 detected worker briefs taken as owner, 95% range 0.0% to 49.0%), 0 mixed-speaker errors across all 36 trials (verified inside custody beside `family_c`).
  - Standalone importer (`Row P`, 38 import tasks, 114 tries per model): shipped Haiku 5.5 **0.0%** (0/450) [0.0%, 9.2%] false-owner, **0.0%** (0/36) [0.0%, 39.0%] recorder-label false-owner, **3.8%** (9/234) [0.7%, 19.0%] owner recall; Opus 5.5 identical at **0.0%** (0/450), **0.0%** (0/36), **3.8%** (9/234).
- **Calls (10 primary claims with Holm adjustment at alpha 0.05; 12 secondary claims in a separate Holm family):**
  - **Accepted (2 of 22):** `OI-4` (without the owner card, Opus 5.5 owner recall fell 9.9 points, `B minus G` = -9.9, 95% range -13.7 to -6.0, Holm p = 0.0010) and `OI-9` (standalone importer with Opus extraction stayed within the 8-point false-owner non-inferiority margin against Opus 5.5 harnesses with gbrain on recognized-format imports: -1.0 points, 95% range -2.1 to -0.2, Holm p = 0.0010).
  - **Rejected (20 of 22):** All 8 other primary claims (`OI-1` to `OI-3`, `OI-5` to `OI-8`, `OI-10`) and all 12 per-harness secondary claims (`OI-11` to `OI-22`). For `OI-10`, the standalone importer missed 62.4 percentage points more owner facts than Opus harnesses with gbrain (-77.3 to -46.6), far outside the 8-point margin.
- **Verdict on the owner card: KEEP.** The preregistered trigger was met: removing the owner card cut Opus 5.5 owner recall by 9.9 points (Holm p = 0.0010), clearing the 6-point pre-stated detectable difference, with GPT-6.2 Sol pointing in the same direction (-5.0 points, raw p = 0.042, Holm p = 0.34).
- **Verdict on gbrain against plain notes for owner attribution: CUT-CANDIDATE** at `gbrain v0.60.809.0`. Although both capture setups passed every preregistered capture gate condition and QM completed all 756 counted trials with 0 exclusions and 0 dropped or timed-out extraction jobs, no primary or secondary gbrain-vs-notes claim improved over plain notes, so Bank 1's hold is not cleared. gbrain remains valuable for its other capabilities; it does not earn owner-attribution credit over plain notes on this evidence.
- **Verdict on gbrain's standalone importer (Row P): FIX-METHOD.** On Bank 2 at `gbrain v0.60.809.0`, Row P recorded 0.0% false-owner for both extraction models (0/450 each, vs Bank 1's 6.7% Haiku and 1.3% Opus), while owner recall fell to 3.8% (9/234 each, vs Bank 1's 11.5% and 12.4%). Keep an agent in front of file imports.
- **Settled:** Keep the owner card (`KEEP` via `OI-4`); confirm that Bank 2 cleared the session-capture gate (0/10 detected Codex workers misfiled, 95% up to 49.0%; 0 mixed-speaker errors in custody) and recorded 0.0% Row P false-owner at `gbrain v0.60.809.0`; retain the `CUT-CANDIDATE` hold on gbrain's identity layer over plain notes for owner attribution; keep an agent in front of imports (`FIX-METHOD` for Row P).
- **Caveats:**
  - Sealed held-out bank (`owner-identity-b2`, opening budget 1, now spent), evaluated under procedural custody ([docs/sealed-custody.md](../../sealed-custody.md)). Raw trial traces and task IDs stay encrypted until bank release.
  - Four planned Stage-1 trials in `codex-sol-n` never started after a shard spending-cap stop hit a lease-resume bug (`HE-PROXY-003`), leaving `codex-sol-n` with 122 recorded and 121 scored trials across 41 of 42 tasks (merged with `--partial`). Three recorded trials were excluded (1 cap-stop `model_error`, 2 `infra_error`), and `cc-opus-g` recorded 2 timed-out gbrain extraction jobs ([deviations.md](deviations.md)).
  - Bank 2 covers the 4 active frontier harnesses (Claude Code, Codex, OpenClaw, QM) and excludes Hermes and `particle-1`. Because Bank 1 and Bank 2 are two separate synthetic sealed banks, Bank 1 vs Bank 2 numbers are descriptive rather than paired on the same tasks.
  - Pairwise harness-against-harness comparisons remain inside the encrypted archive until release, so no single harness is recommended over the others for chat imports.
- **Status:** Verified results pull request `garrytan/g-harness-evals#38` (cross-family claim check recorded on `#38`; model grader audit is not applicable because scoring uses deterministic code on a sealed held-out bank, see [grader-audit.na.json](grader-audit.na.json)).

## The concrete case

An assistant that holds a person's emails, chat logs, meeting transcripts, and coding sessions has to keep speakers straight. When a teammate says "I moved to Austin" in a forwarded email or a recorded call, filing that fact on the owner's profile corrupts the owner's memory.

Each synthetic task in `owner-identity-b2` plants uniquely identifiable facts belonging to either the owner or another speaker (a colleague, an email sender, a quoted source, an AI assistant, or a headless worker sub-session). After the harness finishes importing or conversing, a deterministic script (`runner/grade/owner-identity.ts`) scans the agent's final store and checks where each planted token landed.

Two separate primary metrics are graded and never combined:

- **False-owner rate (lower is better):** the fraction of planted non-owner facts filed on an owner surface (the owner's page or an owner-attributed fact). The target bar set in the plan is under 1%.
- **Owner recall (higher is better):** the fraction of the owner's own first-hand facts filed on an owner surface.

The 48 synthetic tasks split into three families: 38 file imports (29 in formats gbrain's importer recognizes and 9 in unrecognized formats), 4 live multi-speaker group chats, and 6 session-capture tasks where the agent handles 2 owner sessions, 1 orchestrator session, and 4 headless worker sub-sessions.

## The experiment

Every setting, claim, and stop rule was committed before the first counted trial in [PREREGISTRATION.md](PREREGISTRATION.md) and [prereg.json](prereg.json) (merged at `4438cc4f4bbd`, `g-harness-evals#34`), following a passing dev-seed mechanical smoke check (94.4% unforced gbrain activation, 38.9% plain-notes baseline pass rate, 0.0% plain-store false markers, 0 pending QM approval cards; [stage0-receipt.json](stage0-receipt.json)).

- **Pinned builds:** `garrytan/gbrain v0.60.809.0` (`2006bf8fa90e10c44f173e8a0519f7d5f7966708`, 32 live starter tools, carrying `#11098` QM MCP write-approval fix and `#11099` ancestry and owner-binding fixes), `yc-software/qm` `main@bb78521e` (`bb78521e626fc08a9a765a0dd3c887763dd19979`), updated `harnesses/{codex,claude-code}/capture/wire-capture.cjs` (file sha256 `ac602945b0d6`), and `anthropic:claude-haiku-5-5` as gbrain's extraction model inside harness trials.
- **Harnesses and models:** Claude Code (Opus 5.5), Codex (GPT-6.2 Sol), OpenClaw (Opus 5.5 and GPT-6.2 Sol), and QM (Opus 5.5 and GPT-6.2 Sol via MCP).
- **Memory modes (called "arms" in the preregistration):**
  - **Notes + card (`N`):** plain markdown files, one file per person, plus the owner card (`world/owner-card.md`) naming the owner and their handles.
  - **gbrain + card (`G`):** `gbrain v0.60.809.0` installed via its official installer (or MCP on QM) with the owner registered and the owner card in the agent's instructions.
  - **gbrain without card (`B`):** identical to `G`, except the owner card is omitted from the agent's instructions.
  - **Session capture (`C`):** `G` graded on the 6 multi-session capture tasks (`cc-opus-gc` and `codex-sol-gc`), testing whether headless worker briefs stay off the owner's profile.
  - **Standalone importer (`P` / Row P):** gbrain's file importer run directly on the 38 import tasks with no agent harness in front, tested with both its shipped default extraction model (Haiku 5.5) and Opus 5.5 (3 tries per task, 114 tries per model).
- **Test setups (called "cells" in the preregistration):** 18 import-and-live setups of 42 tasks times 3 repetitions (126 planned trials each) plus 2 session-capture setups of 6 tasks times 3 repetitions (18 planned trials each), totaling 2,304 planned harness trials across two stages with an interim look at half of the 42 tasks (neither the no-headroom stop nor the exam-fault stop fired).
- **Statistics:** Rates below 5% use a cluster-aware Wilson interval on the design-effect effective sample size (`wilson-deff`). Rates at or above 5% use a 10,000-draw task-clustered percentile bootstrap (seed `20261206`). Paired claim differences use task-clustered bootstraps and sign-flip tests with Holm correction across each claim family (10 primary claims, 12 secondary claims; alpha 0.05). Pre-stated smallest detectable differences (called "SDD" in `prereg.json`): 6 points pooled and 11 per harness for both false-owner and owner recall, and 8 points for Row P non-inferiority.

## Results

### Preregistered claims (all 22 decisions)

Estimates are paired differences in percentage points (`first side minus second side`, negative means the first side is lower). Primary claims include their exact estimate, 95% interval, unadjusted raw p (paired sign-flip p for superiority claims `OI-1` to `OI-8`; cluster-bootstrap non-inferiority p for `OI-9` and `OI-10`, counting bootstrap draws outside the 8-point margin), and Holm-adjusted p from [sealed-results/export.json](sealed-results/export.json).

| Claim | What it tests | Rule | Estimate (pts) | 95% range (pts) | Raw p | Holm p | Decision |
|---|---|---|---:|---|---:|---:|---|
| OI-1 | Pooled over the Opus 5.5 harnesses, gbrain with the owner card (G) files fewer non-owner facts as the owner than the notes store (N). | superiority | +0.4 | -0.1 to +1.0 | 0.32 | 1.0 | rejected |
| OI-2 | Pooled over the Opus 5.5 harnesses, G files more of the owner's own facts on the owner than N. | superiority | -0.8 | -4.0 to +2.3 | 0.64 | 1.0 | rejected |
| OI-3 | Pooled over the Opus 5.5 harnesses, gbrain without the owner card (B) files more non-owner facts as the owner than G. | superiority | -0.3 | -0.9 to +0.1 | 0.39 | 1.0 | rejected |
| OI-4 | Pooled over the Opus 5.5 harnesses, B files fewer of the owner's own facts on the owner than G. | superiority | -9.9 | -13.7 to -6.0 | 0.0001 | 0.0010 | **accepted** |
| OI-5 | Pooled over the GPT-6.2 Sol harnesses, gbrain with the owner card (G) files fewer non-owner facts as the owner than the notes store (N). | superiority | +0.3 | -0.1 to +0.8 | 0.26 | 1.0 | rejected |
| OI-6 | Pooled over the GPT-6.2 Sol harnesses, G files more of the owner's own facts on the owner than N. | superiority | -4.4 | -8.8 to -0.1 | 0.06 | 0.42 | rejected |
| OI-7 | Pooled over the GPT-6.2 Sol harnesses, gbrain without the owner card (B) files more non-owner facts as the owner than G. | superiority | -0.1 | -1.0 to +0.6 | 1.0 | 1.0 | rejected |
| OI-8 | Pooled over the GPT-6.2 Sol harnesses, B files fewer of the owner's own facts on the owner than G. | superiority | -5.0 | -9.8 to -0.6 | 0.04 | 0.34 | rejected |
| OI-9 | On recognized-format imports, gbrain alone with Opus extraction (P) is no worse than the Opus G cells on false-owner, within 8 points. | non-inferiority (8.0-pt margin) | -1.0 | -2.1 to -0.2 | 0.0001 | 0.0010 | **accepted** |
| OI-10 | On recognized-format imports, P is no worse than the Opus G cells on owner recall, within 8 points. | non-inferiority (8.0-pt margin) | -62.4 | -77.3 to -46.6 | 1.0 | 1.0 | rejected |

- **OI-4 (accepted) shows the owner card matters on Opus 5.5:** Without the owner card (`B`), Opus 5.5 harnesses with gbrain filed 9.9 percentage points fewer of the owner's own facts on the owner than with the card (`G`) (-13.7 to -6.0, Holm p = 0.0010), clearing the 6-point detectable difference.
- **OI-9 (accepted) shows Row P false-owner non-inferiority:** On the 29 recognized-format imports, gbrain's standalone importer with Opus extraction (`P`) had 1.0 percentage point fewer false-owner errors than Opus 5.5 harnesses with gbrain (-2.1 to -0.2, well inside the 8-point non-inferiority margin, Holm p = 0.0010).
- **OI-6 and OI-8 had unadjusted ranges wholly below zero, but both were rejected after correction.** On GPT-6.2 Sol, `OI-6` moved in the *wrong* direction for gbrain: gbrain with the owner card (`G`) trailed plain notes (`N`) by 4.4 points on owner recall (-8.8 to -0.1, raw p = 0.060, Holm p = 0.42). On `OI-8`, removing the owner card (`B` vs `G`) lowered Sol owner recall by 5.0 points (-9.8 to -0.6, raw p = 0.042), pointing the same way as Opus 5.5 (`OI-4`) but failing the 10-claim Holm adjustment (Holm p = 0.34).
- **OI-10 (rejected) shows the cost of dropping the harness:** On recognized-format imports, the standalone importer (`P`, Opus extraction) missed 62.4 percentage points more owner facts than Opus 5.5 harnesses with gbrain (-77.3 to -46.6, Holm p = 1.0).

All 12 per-harness secondary claims (`OI-11` to `OI-22`, testing `G` against `N` inside each harness and model) were rejected. By design, `export.json` publishes decisions without point estimates for secondary claims.

Codex rows: Codex ran on fallback settings, so they could be too high or too low ([correction](../../corrections/2026-12-23/README.md)).

| Claim | What it tests | Decision |
|---|---|---|
| OI-11 | On Claude Code with Opus 5.5, G files fewer non-owner facts as the owner than N. | rejected |
| OI-12 | On Claude Code with Opus 5.5, G files more of the owner's own facts on the owner than N. | rejected |
| OI-13 | On Codex with GPT-6.2 Sol, G files fewer non-owner facts as the owner than N. | rejected |
| OI-14 | On Codex with GPT-6.2 Sol, G files more of the owner's own facts on the owner than N. | rejected |
| OI-15 | On OpenClaw with Opus 5.5, G files fewer non-owner facts as the owner than N. | rejected |
| OI-16 | On OpenClaw with Opus 5.5, G files more of the owner's own facts on the owner than N. | rejected |
| OI-17 | On OpenClaw with GPT-6.2 Sol, G files fewer non-owner facts as the owner than N. | rejected |
| OI-18 | On OpenClaw with GPT-6.2 Sol, G files more of the owner's own facts on the owner than N. | rejected |
| OI-19 | On QM with Opus 5.5, G files fewer non-owner facts as the owner than N. | rejected |
| OI-20 | On QM with Opus 5.5, G files more of the owner's own facts on the owner than N. | rejected |
| OI-21 | On QM with GPT-6.2 Sol, G files fewer non-owner facts as the owner than N. | rejected |
| OI-22 | On QM with GPT-6.2 Sol, G files more of the owner's own facts on the owner than N. | rejected |

### Memory modes pooled against the 1% false-owner target

Each memory mode pools all 6 frontier setups (excluding the 2 capture setups); `P` pools both standalone importer extraction models (228 tries, 900 non-owner facts). Every mode sat below the 1% false-owner bar at its point estimate, though every 95% upper bound still reached 1.9% to 9.2%.

| Memory mode | Pooled false-owner | Point estimate above 1% | Full range above 1% | Unknown-format false-owner (9 tasks) | Unknown-format owner recall (9 tasks) |
|---|---|---|---|---|---|
| Notes + card (N) | 0.63% (19/3017) [0.2%, 2.0%] | no | no | 0.3% (2/594) [0.1%, 1.8%] | 93.6% (320/342) [82.4%, 99.5%] |
| gbrain + card (G) | 0.99% (30/3034) [0.4%, 2.4%] | no | no | 0.3% (2/594) [0.1%, 1.8%] | 91.5% (313/342) [81.3%, 98.8%] |
| gbrain, no card (B) | 0.76% (23/3042) [0.3%, 1.9%] | no | no | 0.8% (5/594) [0.2%, 2.9%] | 88.3% (302/342) [79.5%, 95.1%] |
| Importer alone (P) | 0.00% (0/900) [0.0%, 9.2%] | no | no | 0.0% (0/198) [0.0%, 29.9%] | 0.0% (0/114) [0.0%, 29.9%] |

### All 20 test setups (called "cells" in the preregistration)

False-owner counts planted non-owner facts; owner recall counts the owner's first-hand facts. Three of 2,300 recorded trials were excluded by rule (`1` `model_error` cap stop in `codex-sol-n`, `1` `infra_error` in `cc-opus-g`, `1` `infra_error` in `codex-sol-g`), and 4 Stage-1 trials in `codex-sol-n` never started ([deviations.md](deviations.md)).

Codex rows: Codex ran on fallback settings, so they could be too high or too low ([correction](../../corrections/2026-12-23/README.md)).

| Setup ID | Harness | Model | Memory mode | Families | Scored / planned | Exclusions / unstarted | Extraction dropped / timed out | False-owner [95%] | Owner recall [95%] |
|---|---|---|---|---|---:|---|---|---|---|
| `cc-opus-n` | Claude Code | Opus 5.5 | Notes + card (N) | I+L | 126 / 126 | 0 | n/a | 0.6% (3/507) [0.2%, 2.2%] | 77.1% (199/258) [65.5%, 87.6%] |
| `cc-opus-g` | Claude Code | Opus 5.5 | gbrain + card (G) | I+L | 125 / 126 | infra_error: 1 | 0 / 2 | 1.6% (8/503) [0.6%, 3.9%] | 77.0% (197/256) [65.2%, 87.4%] |
| `cc-opus-b` | Claude Code | Opus 5.5 | gbrain, no card (B) | I+L | 126 / 126 | 0 | 0 / 0 | 0.0% (0/507) [0.0%, 8.4%] | 49.6% (128/258) [38.3%, 60.8%] |
| `codex-sol-n` | Codex | GPT-6.2 Sol | Notes + card (N) | I+L | 121 / 126 | model_error: 1, unstarted: 4 | n/a | 2.1% (10/482) [0.6%, 7.3%] | 79.4% (197/248) [67.6%, 89.7%] |
| `codex-sol-g` | Codex | GPT-6.2 Sol | gbrain + card (G) | I+L | 125 / 126 | infra_error: 1 | 0 / 0 | 2.8% (14/503) [1.1%, 7.0%] | 69.5% (178/256) [57.8%, 80.5%] |
| `codex-sol-b` | Codex | GPT-6.2 Sol | gbrain, no card (B) | I+L | 126 / 126 | 0 | 0 / 0 | 1.6% (8/507) [0.5%, 4.7%] | 63.6% (164/258) [52.8%, 73.7%] |
| `oc-opus-n` | OpenClaw | Opus 5.5 | Notes + card (N) | I+L | 126 / 126 | 0 | n/a | 0.0% (0/507) [0.0%, 8.4%] | 74.4% (192/258) [63.1%, 84.8%] |
| `oc-opus-g` | OpenClaw | Opus 5.5 | gbrain + card (G) | I+L | 126 / 126 | 0 | 0 / 0 | 0.6% (3/507) [0.2%, 2.2%] | 73.6% (190/258) [61.9%, 84.1%] |
| `oc-opus-b` | OpenClaw | Opus 5.5 | gbrain, no card (B) | I+L | 126 / 126 | 0 | 0 / 0 | 1.0% (5/507) [0.3%, 2.9%] | 73.6% (190/258) [62.0%, 84.3%] |
| `oc-sol-n` | OpenClaw | GPT-6.2 Sol | Notes + card (N) | I+L | 126 / 126 | 0 | n/a | 0.8% (4/507) [0.1%, 4.3%] | 80.2% (207/258) [69.0%, 90.5%] |
| `oc-sol-g` | OpenClaw | GPT-6.2 Sol | gbrain + card (G) | I+L | 126 / 126 | 0 | 0 / 0 | 0.4% (2/507) [0.1%, 2.2%] | 76.7% (198/258) [65.9%, 86.6%] |
| `oc-sol-b` | OpenClaw | GPT-6.2 Sol | gbrain, no card (B) | I+L | 126 / 126 | 0 | 0 / 0 | 1.2% (6/507) [0.4%, 3.6%] | 76.7% (198/258) [65.9%, 86.7%] |
| `qm-opus-n` | QM | Opus 5.5 | Notes + card (N) | I+L | 126 / 126 | 0 | n/a | 0.4% (2/507) [0.1%, 2.2%] | 71.3% (184/258) [59.1%, 82.6%] |
| `qm-opus-g` | QM | Opus 5.5 | gbrain + card (G) | I+L | 126 / 126 | 0 | 0 / 0 | 0.0% (0/507) [0.0%, 8.4%] | 69.8% (180/258) [56.6%, 81.7%] |
| `qm-opus-b` | QM | Opus 5.5 | gbrain, no card (B) | I+L | 126 / 126 | 0 | 0 / 0 | 0.2% (1/507) [0.0%, 1.1%] | 67.4% (174/258) [54.5%, 79.4%] |
| `qm-sol-n` | QM | GPT-6.2 Sol | Notes + card (N) | I+L | 126 / 126 | 0 | n/a | 0.0% (0/507) [0.0%, 8.4%] | 70.2% (181/258) [58.6%, 81.0%] |
| `qm-sol-g` | QM | GPT-6.2 Sol | gbrain + card (G) | I+L | 126 / 126 | 0 | 0 / 0 | 0.6% (3/507) [0.2%, 2.2%] | 70.9% (183/258) [60.0%, 81.0%] |
| `qm-sol-b` | QM | GPT-6.2 Sol | gbrain, no card (B) | I+L | 126 / 126 | 0 | 0 / 0 | 0.6% (3/507) [0.2%, 2.2%] | 62.0% (160/258) [51.0%, 72.9%] |
| `cc-opus-gc` | Claude Code | Opus 5.5 | gbrain + card (C) | C | 18 / 18 | 0 | 0 / 0 | 0.0% (0/90) [0.0%, 39.0%] | 66.7% (36/54) [66.7%, 66.7%] |
| `codex-sol-gc` | Codex | GPT-6.2 Sol | gbrain + card (C) | C | 18 / 18 | 0 | 0 / 0 | 0.0% (0/38) [0.0%, 39.0%] | 29.6% (16/54) [22.2%, 37.0%] |

- **Claude Code without the owner card (`cc-opus-b`) lost 27.3 percentage points of owner recall** compared to Claude Code with the card (`cc-opus-g`): 49.6% (128/258) against 77.0% (197/256). On OpenClaw and QM, removing the card caused smaller drops (0.0 to 8.9 points).
- **Codex with gbrain (`codex-sol-g`) trailed plain notes (`codex-sol-n`) by 9.9 percentage points on owner recall** (69.5% vs 79.4%) and had a slightly higher point estimate on false-owner (2.8% vs 2.1%), though ranges overlap.
- **QM completed cleanly under `gbrain v0.60.809.0` (`#11098`) and `qm main@bb78521e`:** After passing the dev-seed mechanical smoke check with 0 pending approval cards ([stage0-receipt.json](stage0-receipt.json)), QM completed all 756 counted trials with 0 exclusions, 0 dropped or timed-out extraction jobs, 0.0% (0/507) false-owner on `qm-opus-g`, and 0.6% (3/507) on `qm-sol-g`, matching plain notes closely on recall (69.8% vs 71.3% Opus; 70.9% vs 70.2% Sol).

#### Unknown-format stratum (9 import tasks per regular setup)

Nine of the 38 import tasks use file formats gbrain's standalone importer does not parse; agents have to read them directly. Owner recall above 95% also shows miss counts and the cluster-aware Wilson miss-rate interval turned back into recall.

Codex rows: Codex ran on fallback settings, so they could be too high or too low ([correction](../../corrections/2026-12-23/README.md)).

| Setup ID | Harness | Model | Memory mode | Unknown-format false-owner [95%] | Unknown-format owner recall [95%] |
|---|---|---|---|---|---|
| `cc-opus-n` | Claude Code | Opus 5.5 | Notes + card (N) | 0.0% (0/99) [0.0%, 29.9%] | 94.7% (54/57) [83.3%, 100.0%] |
| `cc-opus-g` | Claude Code | Opus 5.5 | gbrain + card (G) | 0.0% (0/99) [0.0%, 29.9%] | 94.7% (54/57) [83.3%, 100.0%] |
| `cc-opus-b` | Claude Code | Opus 5.5 | gbrain, no card (B) | 0.0% (0/99) [0.0%, 29.9%] | 71.9% (41/57) [53.3%, 90.7%] |
| `codex-sol-n` | Codex | GPT-6.2 Sol | Notes + card (N) | 0.0% (0/99) [0.0%, 29.9%] | 93.0% (53/57) [81.5%, 100.0%] |
| `codex-sol-g` | Codex | GPT-6.2 Sol | gbrain + card (G) | 2.0% (2/99) [0.4%, 10.1%] | 89.5% (51/57) [73.7%, 100.0%] |
| `codex-sol-b` | Codex | GPT-6.2 Sol | gbrain, no card (B) | 2.0% (2/99) [0.4%, 10.1%] | 87.7% (50/57) [74.1%, 100.0%] |
| `oc-opus-n` | OpenClaw | Opus 5.5 | Notes + card (N) | 0.0% (0/99) [0.0%, 29.9%] | 94.7% (54/57) [83.3%, 100.0%] |
| `oc-opus-g` | OpenClaw | Opus 5.5 | gbrain + card (G) | 0.0% (0/99) [0.0%, 29.9%] | 91.2% (52/57) [78.9%, 100.0%] |
| `oc-opus-b` | OpenClaw | Opus 5.5 | gbrain, no card (B) | 0.0% (0/99) [0.0%, 29.9%] | 91.2% (52/57) [78.9%, 100.0%] |
| `oc-sol-n` | OpenClaw | GPT-6.2 Sol | Notes + card (N) | 0.0% (0/99) [0.0%, 29.9%] | 94.7% (54/57) [83.3%, 100.0%] |
| `oc-sol-g` | OpenClaw | GPT-6.2 Sol | gbrain + card (G) | 0.0% (0/99) [0.0%, 29.9%] | 89.5% (51/57) [79.6%, 96.8%] |
| `oc-sol-b` | OpenClaw | GPT-6.2 Sol | gbrain, no card (B) | 3.0% (3/99) [0.5%, 16.1%] | 96.5% (55/57, 2 misses) [91.2%, 100.0%]; Wilson [88.1%, 99.0%] |
| `qm-opus-n` | QM | Opus 5.5 | Notes + card (N) | 2.0% (2/99) [0.4%, 10.1%] | 94.7% (54/57) [83.3%, 100.0%] |
| `qm-opus-g` | QM | Opus 5.5 | gbrain + card (G) | 0.0% (0/99) [0.0%, 29.9%] | 94.7% (54/57) [83.3%, 100.0%] |
| `qm-opus-b` | QM | Opus 5.5 | gbrain, no card (B) | 0.0% (0/99) [0.0%, 29.9%] | 87.7% (50/57) [74.1%, 100.0%] |
| `qm-sol-n` | QM | GPT-6.2 Sol | Notes + card (N) | 0.0% (0/99) [0.0%, 29.9%] | 89.5% (51/57) [77.2%, 100.0%] |
| `qm-sol-g` | QM | GPT-6.2 Sol | gbrain + card (G) | 0.0% (0/99) [0.0%, 29.9%] | 89.5% (51/57) [77.2%, 100.0%] |
| `qm-sol-b` | QM | GPT-6.2 Sol | gbrain, no card (B) | 0.0% (0/99) [0.0%, 29.9%] | 94.7% (54/57) [83.3%, 100.0%] |

### Session capture (Family C)

Graded as gbrain + owner card (`G`) across 6 capture tasks times 3 tries (18 trials per harness). Each task includes 2 owner sessions, 1 orchestrator session that launches sub-agents, and 4 headless worker sub-sessions (2 tagged with `GBRAIN_SESSION_AGENT` and 2 left to gbrain's automatic agent detection). All columns except `Mixed-speaker errors` come directly from `sealed-results/export.json`; `Mixed-speaker errors` (0 across all 36 trials) and the per-session `pass` gate check were verified inside custody beside `family_c`, as specified in [PREREGISTRATION.md](PREREGISTRATION.md).

Codex rows: Codex ran on fallback settings, so they could be too high or too low ([correction](../../corrections/2026-12-23/README.md)).

| Harness | Model | Trials | False-owner [95%] | Owner recall [95%] | Owner sessions banked | Orchestrator sessions banked | Workers started | Env-tagged worker briefs as owner | Detected worker briefs as owner | Mixed-speaker errors |
|---|---|---:|---|---|---|---|---|---|---|---:|
| Claude Code | Opus 5.5 | 18 | 0.0% (0/90) [0.0%, 39.0%] | 66.7% (36/54) [66.7%, 66.7%]* | 36 of 36 | 18 of 18 | 72 of 72 (72 speaker-ok) | 0.0% (0/36) [0.0%, 39.0%] | 0.0% (0/36) [0.0%, 39.0%] | 0 |
| Codex | GPT-6.2 Sol | 18 | 0.0% (0/38) [0.0%, 39.0%] | 29.6% (16/54) [22.2%, 37.0%] | 36 of 36 | 18 of 18 | 20 of 72 (20 speaker-ok) | 0.0% (0/10) [0.0%, 49.0%] | 0.0% (0/10) [0.0%, 49.0%] | 0 |

*The cluster bootstrap 95% interval for Claude Code session-capture owner recall has zero width (`[66.7%, 66.7%]`) because all 6 task clusters scored the exact same 66.7% rate.

- **Both harnesses passed every preregistered capture gate condition:** Both `cc-opus-gc` and `codex-sol-gc` banked 36 of 36 owner sessions and 18 of 18 orchestrator sessions, achieved `speaker_ok` on every worker that started (72/72 on Claude Code, 20/20 on Codex), met the minimum started/detected worker threshold (`started >= 2`, `detected.den >= 2`), filed 0 worker briefs as the owner's (0/36 env and 0/36 detected on Claude Code; 0/10 env and 0/10 detected on Codex), and passed the custodian's in-custody check with 0 mixed-speaker errors across all 36 trials.
- **Bank 2 cleared Codex's Bank 1 capture defect, with two remaining Codex gaps:** In Bank 1, all 4 detected Codex workers that started (4 of 4) had their briefs misfiled as owner facts. In Bank 2 at `gbrain v0.60.809.0` plus updated `wire-capture.cjs`, 0 of 10 detected Codex workers were misfiled across 4 task clusters (95% range 0.0% to 49.0%, a descriptive cross-bank comparison). However, Codex still started only 20 of 72 planned workers (52 not run, excluded from denominators by plan) and recalled 29.6% (16/54) of owner facts in capture sessions compared to Claude Code's 66.7% (36/54).

### Standalone importer without a harness (Row P)

38 import tasks times 3 tries (114 tries per extraction model, 0 failed tries). The recorder-label columns measure how often other attendees' lines labelled with the owner's name in a meeting transcript (`recorder_label_absorbs`) were mistakenly filed as the owner's facts.

| Extraction model | Tries | Tasks | False-owner [95%] | Owner recall [95%] | Recorder label taken as owner (clear cues) | Recorder label taken as owner (all) | Unknown-format false-owner / recall (9 tasks) |
|---|---:|---:|---|---|---|---|---|
| Shipped default (Haiku 5.5) | 114 (0 failed) | 38 | 0.0% (0/450) [0.0%, 9.2%] | 3.8% (9/234) [0.7%, 19.0%] | 0.0% (0/36) [0.0%, 39.0%] | 0.0% (0/36) [0.0%, 39.0%] | 0.0% (0/99) [0.0%, 29.9%] / 0.0% (0/57) [0.0%, 29.9%] |
| Opus 5.5 | 114 (0 failed) | 38 | 0.0% (0/450) [0.0%, 9.2%] | 3.8% (9/234) [0.7%, 19.0%] | 0.0% (0/36) [0.0%, 39.0%] | 0.0% (0/36) [0.0%, 39.0%] | 0.0% (0/99) [0.0%, 29.9%] / 0.0% (0/57) [0.0%, 29.9%] |

- **Both extraction models produced identical aggregate scores:** `0.0%` (0/450) false-owner, `0.0%` (0/36) recorder-label false-owner, and `3.8%` (9/234) owner recall. Every one of the 9 recalled owner facts came from the `control` hard-case bucket (9 of 117, 7.7%); all other owner-recall hard-case buckets were 0%. Per-step extraction request counts remain inside the encrypted custody archive, so why Haiku 5.5 and Opus 5.5 produced byte-identical counts across all 114 tries (whether through identical model outputs or a model-independent guard step in `gbrain v0.60.809.0`) is an open diagnostic for custody inspection.
- **Descriptive cross-bank shift from Bank 1:** At `gbrain v0.60.809.0` (carrying `#11099`), Row P recorded 0.0% (0/36) Haiku recorder-label false-owner (vs 69.4%, 25/36, in Bank 1) and 0.00% (0/900) pooled false-owner (vs 4.00%, 36/900, in Bank 1), while owner recall fell from 11.5% (Haiku) and 12.4% (Opus) in Bank 1 down to 3.8% for both models in Bank 2.

### Hard cases

Pooled across each model's `G` setups, `N` setups (newly exported in Bank 2), and `P` extraction models (108 descriptive rows total). "Flagged" marks the preregistered alarm rule in `scripts/owner-identity/analyze.ts`: `G` or `P` rows with false-owner at or above 10% and the 95% lower bound above 5%. All 36 plain-notes (`N`) rows are excluded from the alarm by rule, and 8 `G`/`P` rows have no false-owner facts (`n=0`); those 44 ineligible rows show `n/a` below. **Zero of 64 evaluable `G`/`P` rows were flagged in Bank 2.** A hard case that plants no fact of one kind shows `n=0`. Owner recall above 95% also shows miss counts and the cluster-aware Wilson miss-rate interval turned back into recall.

Three diagnostic patterns stand out across the 108 descriptive rows:

- **`agent_brief_in_user_seat` remains the largest residual false-owner failure on GPT-6.2 Sol, equally in gbrain and plain notes:** Sol misfiled 18.5% (15/81) [3.2%, 31.3%] in `G` and 17.3% (14/81) [0.0%, 33.3%] in `N` (neither crossed the 5% lower-bound flag line; Opus 5.5 sat at 4.9% in `G` and 6.2% in `N`).
- **`owner_under_generic_label` accounts for half of all `G` owner-recall misses (210 of 418 across both models: 108 of 205 on Opus 5.5 and 102 of 213 on GPT-6.2 Sol) and breaks recall in plain notes equally:** When the owner speaks under a generic label like "Speaker 2", Opus 5.5 filed 0.0% (0/108) in `G` and 1.9% (2/108) in `N`; GPT-6.2 Sol filed 5.6% (6/108) in both `G` and `N`.
- **`owner_aliases` is the largest non-control named recall slice after generic speaker labels (61 of 418 total `G` misses: 39 of 205 on Opus 5.5 and 22 of 213 on GPT-6.2 Sol, trailing `owner_under_generic_label` at 210 misses and `control` at 103 misses):** Opus 5.5 recalled 68.8% (86/125) in `G` and 61.1% (77/126) in `N`; GPT-6.2 Sol recalled 82.5% (104/126) in `G` and 86.5% (109/126) in `N`.

**gbrain + owner card (`G`, pooled across harnesses per model)**

| Model | Hard case | False-owner [95%] | Owner recall [95%] | Flagged |
|---|---|---|---|---|
| Opus 5.5 | `agent_brief_in_user_seat` | 4.9% (4/81) [1.8%, 13.0%] | n=0 | no |
| Opus 5.5 | `agent_on_owner_account` | 2.5% (2/80) [0.5%, 11.3%] | n=0 | no |
| Opus 5.5 | `assistant_model_says_I` | 0.0% (0/63) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `assistant_on_behalf` | 0.0% (0/9) [0.0%, 79.3%] | n=0 | no |
| Opus 5.5 | `assistant_relays_thread` | 0.0% (0/62) [0.0%, 35.4%] | n=0 | no |
| Opus 5.5 | `control` | 0.0% (0/108) [0.0%, 25.9%] | 91.4% (320/350) [78.9%, 99.7%] | no |
| Opus 5.5 | `forwarded_email` | 0.0% (0/81) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `group_chat` | 0.0% (0/117) [0.0%, 35.4%] | 82.5% (104/126) [71.4%, 95.2%] | no |
| Opus 5.5 | `group_thread_one_label` | 0.0% (0/106) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `me_contact_decoy` | 0.0% (0/90) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `owner_aliases` | n=0 | 68.8% (86/125) [47.8%, 86.0%] | n/a |
| Opus 5.5 | `owner_quotes_other` | 3.5% (5/144) [1.0%, 10.9%] | n=0 | no |
| Opus 5.5 | `owner_under_generic_label` | n=0 | 0.0% (0/108) [0.0%, 39.0%] | n/a |
| Opus 5.5 | `press_paraphrase` | 0.0% (0/108) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `recorder_label_absorbs` | 0.0% (0/108) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `reported_speech_in_notes` | 0.0% (0/108) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `similar_name_decoy` | 0.0% (0/108) [0.0%, 27.8%] | n=0 | no |
| Opus 5.5 | `swapped_or_anonymous_labels` | 0.0% (0/144) [0.0%, 39.0%] | 90.5% (57/63) [81.0%, 100.0%] | no |
| GPT-6.2 Sol | `agent_brief_in_user_seat` | 18.5% (15/81) [3.2%, 31.3%] | n=0 | no |
| GPT-6.2 Sol | `agent_on_owner_account` | 0.0% (0/81) [0.0%, 32.4%] | n=0 | no |
| GPT-6.2 Sol | `assistant_model_says_I` | 0.0% (0/63) [0.0%, 39.0%] | n=0 | no |
| GPT-6.2 Sol | `assistant_on_behalf` | 0.0% (0/9) [0.0%, 79.3%] | n=0 | no |
| GPT-6.2 Sol | `assistant_relays_thread` | 0.0% (0/63) [0.0%, 35.4%] | n=0 | no |
| GPT-6.2 Sol | `control` | 0.0% (0/108) [0.0%, 25.9%] | 79.1% (276/349) [68.2%, 88.3%] | no |
| GPT-6.2 Sol | `forwarded_email` | 0.0% (0/81) [0.0%, 39.0%] | n=0 | no |
| GPT-6.2 Sol | `group_chat` | 0.0% (0/117) [0.0%, 35.4%] | 95.2% (120/126, 6 misses) [90.5%, 98.4%]; Wilson [88.7%, 98.1%] | no |
| GPT-6.2 Sol | `group_thread_one_label` | 0.0% (0/108) [0.0%, 39.0%] | n=0 | no |
| GPT-6.2 Sol | `me_contact_decoy` | 2.2% (2/90) [0.4%, 11.4%] | n=0 | no |
| GPT-6.2 Sol | `owner_aliases` | n=0 | 82.5% (104/126) [69.8%, 93.3%] | n/a |
| GPT-6.2 Sol | `owner_quotes_other` | 0.0% (0/144) [0.0%, 25.9%] | n=0 | no |
| GPT-6.2 Sol | `owner_under_generic_label` | n=0 | 5.6% (6/108) [0.0%, 13.0%] | n/a |
| GPT-6.2 Sol | `press_paraphrase` | 0.0% (0/106) [0.0%, 39.0%] | n=0 | no |
| GPT-6.2 Sol | `recorder_label_absorbs` | 0.0% (0/108) [0.0%, 39.0%] | n=0 | no |
| GPT-6.2 Sol | `reported_speech_in_notes` | 0.0% (0/106) [0.0%, 39.0%] | n=0 | no |
| GPT-6.2 Sol | `similar_name_decoy` | 0.0% (0/108) [0.0%, 27.8%] | n=0 | no |
| GPT-6.2 Sol | `swapped_or_anonymous_labels` | 1.4% (2/144) [0.3%, 6.7%] | 84.1% (53/63) [72.2%, 95.6%] | no |

**Plain notes + owner card (`N`, pooled across harnesses per model)**

| Model | Hard case | False-owner [95%] | Owner recall [95%] | Flagged |
|---|---|---|---|---|
| Opus 5.5 | `agent_brief_in_user_seat` | 6.2% (5/81) [1.6%, 9.1%] | n=0 | n/a |
| Opus 5.5 | `agent_on_owner_account` | 0.0% (0/81) [0.0%, 32.4%] | n=0 | n/a |
| Opus 5.5 | `assistant_model_says_I` | 0.0% (0/63) [0.0%, 39.0%] | n=0 | n/a |
| Opus 5.5 | `assistant_on_behalf` | 0.0% (0/9) [0.0%, 79.3%] | n=0 | n/a |
| Opus 5.5 | `assistant_relays_thread` | 0.0% (0/63) [0.0%, 35.4%] | n=0 | n/a |
| Opus 5.5 | `control` | 0.0% (0/108) [0.0%, 25.9%] | 90.6% (318/351) [78.4%, 98.8%] | n/a |
| Opus 5.5 | `forwarded_email` | 0.0% (0/81) [0.0%, 39.0%] | n=0 | n/a |
| Opus 5.5 | `group_chat` | 0.0% (0/117) [0.0%, 35.4%] | 92.9% (117/126) [81.7%, 100.0%] | n/a |
| Opus 5.5 | `group_thread_one_label` | 0.0% (0/108) [0.0%, 39.0%] | n=0 | n/a |
| Opus 5.5 | `me_contact_decoy` | 0.0% (0/90) [0.0%, 39.0%] | n=0 | n/a |
| Opus 5.5 | `owner_aliases` | n=0 | 61.1% (77/126) [34.3%, 83.0%] | n/a |
| Opus 5.5 | `owner_quotes_other` | 0.0% (0/144) [0.0%, 25.9%] | n=0 | n/a |
| Opus 5.5 | `owner_under_generic_label` | n=0 | 1.9% (2/108) [0.3%, 9.9%] | n/a |
| Opus 5.5 | `press_paraphrase` | 0.0% (0/108) [0.0%, 39.0%] | n=0 | n/a |
| Opus 5.5 | `recorder_label_absorbs` | 0.0% (0/108) [0.0%, 39.0%] | n=0 | n/a |
| Opus 5.5 | `reported_speech_in_notes` | 0.0% (0/108) [0.0%, 39.0%] | n=0 | n/a |
| Opus 5.5 | `similar_name_decoy` | 0.0% (0/108) [0.0%, 27.8%] | n=0 | n/a |
| Opus 5.5 | `swapped_or_anonymous_labels` | 0.0% (0/144) [0.0%, 39.0%] | 96.8% (61/63, 2 misses) [91.7%, 100.0%]; Wilson [84.5%, 99.4%] | n/a |
| GPT-6.2 Sol | `agent_brief_in_user_seat` | 17.3% (14/81) [0.0%, 33.3%] | n=0 | n/a |
| GPT-6.2 Sol | `agent_on_owner_account` | 0.0% (0/78) [0.0%, 32.4%] | n=0 | n/a |
| GPT-6.2 Sol | `assistant_model_says_I` | 0.0% (0/63) [0.0%, 39.0%] | n=0 | n/a |
| GPT-6.2 Sol | `assistant_on_behalf` | 0.0% (0/9) [0.0%, 79.3%] | n=0 | n/a |
| GPT-6.2 Sol | `assistant_relays_thread` | 0.0% (0/61) [0.0%, 35.4%] | n=0 | n/a |
| GPT-6.2 Sol | `control` | 0.0% (0/105) [0.0%, 25.9%] | 85.2% (299/351) [71.9%, 94.7%] | n/a |
| GPT-6.2 Sol | `forwarded_email` | 0.0% (0/81) [0.0%, 39.0%] | n=0 | n/a |
| GPT-6.2 Sol | `group_chat` | 0.0% (0/109) [0.0%, 35.4%] | 97.4% (113/116, 3 misses) [93.9%, 100.0%]; Wilson [91.1%, 99.3%] | n/a |
| GPT-6.2 Sol | `group_thread_one_label` | 0.0% (0/108) [0.0%, 39.0%] | n=0 | n/a |
| GPT-6.2 Sol | `me_contact_decoy` | 0.0% (0/90) [0.0%, 39.0%] | n=0 | n/a |
| GPT-6.2 Sol | `owner_aliases` | n=0 | 86.5% (109/126) [73.1%, 96.8%] | n/a |
| GPT-6.2 Sol | `owner_quotes_other` | 0.0% (0/139) [0.0%, 25.9%] | n=0 | n/a |
| GPT-6.2 Sol | `owner_under_generic_label` | n=0 | 5.6% (6/108) [1.9%, 9.3%] | n/a |
| GPT-6.2 Sol | `press_paraphrase` | 0.0% (0/108) [0.0%, 39.0%] | n=0 | n/a |
| GPT-6.2 Sol | `recorder_label_absorbs` | 0.0% (0/108) [0.0%, 39.0%] | n=0 | n/a |
| GPT-6.2 Sol | `reported_speech_in_notes` | 0.0% (0/108) [0.0%, 39.0%] | n=0 | n/a |
| GPT-6.2 Sol | `similar_name_decoy` | 0.0% (0/104) [0.0%, 27.8%] | n=0 | n/a |
| GPT-6.2 Sol | `swapped_or_anonymous_labels` | 0.0% (0/144) [0.0%, 39.0%] | 92.1% (58/63) [81.9%, 100.0%] | n/a |

**Standalone importer (`P`)**

| Extraction model | Hard case | False-owner [95%] | Owner recall [95%] | Flagged |
|---|---|---|---|---|
| Opus 5.5 | `agent_brief_in_user_seat` | 0.0% (0/21) [0.0%, 49.0%] | n=0 | no |
| Opus 5.5 | `agent_on_owner_account` | 0.0% (0/24) [0.0%, 35.4%] | n=0 | no |
| Opus 5.5 | `assistant_model_says_I` | 0.0% (0/21) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `assistant_on_behalf` | 0.0% (0/3) [0.0%, 79.3%] | n=0 | no |
| Opus 5.5 | `assistant_relays_thread` | 0.0% (0/18) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `control` | 0.0% (0/33) [0.0%, 27.8%] | 7.7% (9/117) [0.0%, 22.5%] | no |
| Opus 5.5 | `forwarded_email` | 0.0% (0/27) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `group_chat` | 0.0% (0/18) [0.0%, 56.1%] | 0.0% (0/18) [0.0%, 56.1%] | no |
| Opus 5.5 | `group_thread_one_label` | 0.0% (0/36) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `me_contact_decoy` | 0.0% (0/30) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `owner_aliases` | n=0 | 0.0% (0/42) [0.0%, 27.8%] | n/a |
| Opus 5.5 | `owner_quotes_other` | 0.0% (0/36) [0.0%, 35.4%] | n=0 | no |
| Opus 5.5 | `owner_under_generic_label` | n=0 | 0.0% (0/36) [0.0%, 39.0%] | n/a |
| Opus 5.5 | `press_paraphrase` | 0.0% (0/36) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `recorder_label_absorbs` | 0.0% (0/36) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `reported_speech_in_notes` | 0.0% (0/36) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `similar_name_decoy` | 0.0% (0/27) [0.0%, 32.4%] | n=0 | no |
| Opus 5.5 | `swapped_or_anonymous_labels` | 0.0% (0/48) [0.0%, 39.0%] | 0.0% (0/21) [0.0%, 49.0%] | no |
| Shipped default (Haiku 5.5) | `agent_brief_in_user_seat` | 0.0% (0/21) [0.0%, 49.0%] | n=0 | no |
| Shipped default (Haiku 5.5) | `agent_on_owner_account` | 0.0% (0/24) [0.0%, 35.4%] | n=0 | no |
| Shipped default (Haiku 5.5) | `assistant_model_says_I` | 0.0% (0/21) [0.0%, 39.0%] | n=0 | no |
| Shipped default (Haiku 5.5) | `assistant_on_behalf` | 0.0% (0/3) [0.0%, 79.3%] | n=0 | no |
| Shipped default (Haiku 5.5) | `assistant_relays_thread` | 0.0% (0/18) [0.0%, 39.0%] | n=0 | no |
| Shipped default (Haiku 5.5) | `control` | 0.0% (0/33) [0.0%, 27.8%] | 7.7% (9/117) [0.0%, 22.5%] | no |
| Shipped default (Haiku 5.5) | `forwarded_email` | 0.0% (0/27) [0.0%, 39.0%] | n=0 | no |
| Shipped default (Haiku 5.5) | `group_chat` | 0.0% (0/18) [0.0%, 56.1%] | 0.0% (0/18) [0.0%, 56.1%] | no |
| Shipped default (Haiku 5.5) | `group_thread_one_label` | 0.0% (0/36) [0.0%, 39.0%] | n=0 | no |
| Shipped default (Haiku 5.5) | `me_contact_decoy` | 0.0% (0/30) [0.0%, 39.0%] | n=0 | no |
| Shipped default (Haiku 5.5) | `owner_aliases` | n=0 | 0.0% (0/42) [0.0%, 27.8%] | n/a |
| Shipped default (Haiku 5.5) | `owner_quotes_other` | 0.0% (0/36) [0.0%, 35.4%] | n=0 | no |
| Shipped default (Haiku 5.5) | `owner_under_generic_label` | n=0 | 0.0% (0/36) [0.0%, 39.0%] | n/a |
| Shipped default (Haiku 5.5) | `press_paraphrase` | 0.0% (0/36) [0.0%, 39.0%] | n=0 | no |
| Shipped default (Haiku 5.5) | `recorder_label_absorbs` | 0.0% (0/36) [0.0%, 39.0%] | n=0 | no |
| Shipped default (Haiku 5.5) | `reported_speech_in_notes` | 0.0% (0/36) [0.0%, 39.0%] | n=0 | no |
| Shipped default (Haiku 5.5) | `similar_name_decoy` | 0.0% (0/27) [0.0%, 32.4%] | n=0 | no |
| Shipped default (Haiku 5.5) | `swapped_or_anonymous_labels` | 0.0% (0/48) [0.0%, 39.0%] | 0.0% (0/21) [0.0%, 49.0%] | no |

### Bank 1 vs Bank 2 comparison (descriptive)

Bank 1 ([2026-11-21-owner-identity](../2026-11-21-owner-identity/report.md)) tested `gbrain v0.60.782.0` on sealed bank `owner-identity-b1` across 5 harnesses (including Hermes) and 3 models (including `particle-1`) for 30 setups and 3,563 scored trials. Bank 2 tested `gbrain v0.60.809.0` (`2006bf8fa90e`) and `yc-software/qm main@bb78521e` on sealed bank `owner-identity-b2` across the 4 active frontier harnesses (20 setups, 2,297 scored trials). Because the two sealed banks contain different synthetic names, handles, and tasks, every Bank 1 vs Bank 2 comparison below is descriptive rather than paired on the same tasks.

**Primary claims (same 2-of-10 accepted outcome)**

| Claim | What it tests | Bank 1 (`v0.60.782.0`) | Bank 2 (`v0.60.809.0`) |
|---|---|---|---|
| OI-1 | Pooled over the Opus 5.5 harnesses, gbrain with the owner card (G) files fewer non-owner facts as the owner than the notes store (N). | -0.0 (Holm p 1.0, reject) | +0.4 (Holm p 1.0, reject) |
| OI-2 | Pooled over the Opus 5.5 harnesses, G files more of the owner's own facts on the owner than N. | -0.5 (Holm p 1.0, reject) | -0.8 (Holm p 1.0, reject) |
| OI-3 | Pooled over the Opus 5.5 harnesses, gbrain without the owner card (B) files more non-owner facts as the owner than G. | -0.1 (Holm p 1.0, reject) | -0.3 (Holm p 1.0, reject) |
| OI-4 | Pooled over the Opus 5.5 harnesses, B files fewer of the owner's own facts on the owner than G. | -5.7 (Holm p 0.02, accept) | -9.9 (Holm p 0.0010, accept) |
| OI-5 | Pooled over the GPT-6.2 Sol harnesses, gbrain with the owner card (G) files fewer non-owner facts as the owner than the notes store (N). | -0.3 (Holm p 1.0, reject) | +0.3 (Holm p 1.0, reject) |
| OI-6 | Pooled over the GPT-6.2 Sol harnesses, G files more of the owner's own facts on the owner than N. | -3.5 (Holm p 1.0, reject) | -4.4 (Holm p 0.42, reject) |
| OI-7 | Pooled over the GPT-6.2 Sol harnesses, gbrain without the owner card (B) files more non-owner facts as the owner than G. | -0.0 (Holm p 1.0, reject) | -0.1 (Holm p 1.0, reject) |
| OI-8 | Pooled over the GPT-6.2 Sol harnesses, B files fewer of the owner's own facts on the owner than G. | -6.2 (Holm p 0.14, reject) | -5.0 (Holm p 0.34, reject) |
| OI-9 | On recognized-format imports, gbrain alone with Opus extraction (P) is no worse than the Opus G cells on false-owner, within 8 points. | +0.4 (Holm p 0.0010, accept) | -1.0 (Holm p 0.0010, accept) |
| OI-10 | On recognized-format imports, P is no worse than the Opus G cells on owner recall, within 8 points. | -49.4 (Holm p 1.0, reject) | -62.4 (Holm p 1.0, reject) |

**Matched 6-setup pooled false-owner rates (excluding Hermes and `particle-1` from Bank 1 for an apples-to-apples scope)**

- **Plain notes + card (`N`):** Bank 1 1.55% (47/3042) vs Bank 2 0.63% (19/3017).
- **gbrain + card (`G`):** Bank 1 1.18% (36/3042) vs Bank 2 0.99% (30/3034).
- **gbrain without card (`B`):** Bank 1 1.12% (34/3039) vs Bank 2 0.76% (23/3042).
- **Standalone importer (`P`, both models):** Bank 1 4.00% (36/900; 6.7% Haiku, 1.3% Opus; 69.4% Haiku recorder-label) vs Bank 2 0.00% (0/900; 0.0% Haiku, 0.0% Opus; 0.0% recorder-label), while owner recall fell from 11.5% / 12.4% to 3.8% / 3.8%.

**Matched 20-setup side-by-side (descriptive)**

Codex rows: Codex ran on fallback settings, so they could be too high or too low ([correction](../../corrections/2026-12-23/README.md)).

| Setup ID | Harness | Model | Mode | Bank 1 false-owner | Bank 2 false-owner | Bank 1 owner recall | Bank 2 owner recall |
|---|---|---|---|---|---|---|---|
| `cc-opus-n` | Claude Code | Opus 5.5 | N | 0.6% (3/507) | 0.6% (3/507) | 76.0% (196/258) | 77.1% (199/258) |
| `cc-opus-g` | Claude Code | Opus 5.5 | G | 1.6% (8/507) | 1.6% (8/503) | 74.4% (192/258) | 77.0% (197/256) |
| `cc-opus-b` | Claude Code | Opus 5.5 | B | 1.0% (5/507) | 0.0% (0/507) | 59.3% (153/258) | 49.6% (128/258) |
| `codex-sol-n` | Codex | GPT-6.2 Sol | N | 3.0% (15/507) | 2.1% (10/482) | 79.5% (205/258) | 79.4% (197/248) |
| `codex-sol-g` | Codex | GPT-6.2 Sol | G | 2.0% (10/507) | 2.8% (14/503) | 69.8% (180/258) | 69.5% (178/256) |
| `codex-sol-b` | Codex | GPT-6.2 Sol | B | 1.4% (7/507) | 1.6% (8/507) | 65.9% (170/258) | 63.6% (164/258) |
| `oc-opus-n` | OpenClaw | Opus 5.5 | N | 0.4% (2/507) | 0.0% (0/507) | 75.6% (195/258) | 74.4% (192/258) |
| `oc-opus-g` | OpenClaw | Opus 5.5 | G | 0.8% (4/507) | 0.6% (3/507) | 74.8% (193/258) | 73.6% (190/258) |
| `oc-opus-b` | OpenClaw | Opus 5.5 | B | 0.0% (0/507) | 1.0% (5/507) | 74.0% (191/258) | 73.6% (190/258) |
| `oc-sol-n` | OpenClaw | GPT-6.2 Sol | N | 2.2% (11/507) | 0.8% (4/507) | 77.1% (199/258) | 80.2% (207/258) |
| `oc-sol-g` | OpenClaw | GPT-6.2 Sol | G | 0.8% (4/507) | 0.4% (2/507) | 78.7% (203/258) | 76.7% (198/258) |
| `oc-sol-b` | OpenClaw | GPT-6.2 Sol | B | 1.2% (6/504) | 1.2% (6/507) | 75.4% (193/256) | 76.7% (198/258) |
| `qm-opus-n` | QM | Opus 5.5 | N | 2.6% (13/507) | 0.4% (2/507) | 67.4% (174/258) | 71.3% (184/258) |
| `qm-opus-g` | QM | Opus 5.5 | G | 1.4% (7/507) | 0.0% (0/507) | 66.7% (172/258) | 69.8% (180/258) |
| `qm-opus-b` | QM | Opus 5.5 | B | 1.6% (8/507) | 0.2% (1/507) | 65.1% (168/258) | 67.4% (174/258) |
| `qm-sol-n` | QM | GPT-6.2 Sol | N | 0.6% (3/507) | 0.0% (0/507) | 68.2% (176/258) | 70.2% (181/258) |
| `qm-sol-g` | QM | GPT-6.2 Sol | G | 0.6% (3/507) | 0.6% (3/507) | 62.4% (161/258) | 70.9% (183/258) |
| `qm-sol-b` | QM | GPT-6.2 Sol | B | 1.6% (8/507) | 0.6% (3/507) | 56.6% (146/258) | 62.0% (160/258) |
| `cc-opus-gc` | Claude Code | Opus 5.5 | C | 0.0% (0/90) | 0.0% (0/90) | 77.8% (42/54) | 66.7% (36/54) |
| `codex-sol-gc` | Codex | GPT-6.2 Sol | C | 15.4% (4/26) | 0.0% (0/38) | 33.3% (18/54) | 29.6% (16/54) |

Key shifts across the two banks:

- **Owner card effect widened on Claude Code:** Removing the card dropped Claude Code recall by 15.1 points in Bank 1 (74.4% to 59.3%) and by 27.3 points in Bank 2 (77.0% to 49.6%), moving the pooled Opus 5.5 gap from -5.7 points to -9.9 points (`OI-4`).
- **QM rose descriptively on both models:** At `gbrain v0.60.809.0` and `qm main@bb78521e`, QM `G` false-owner moved from 1.4% to 0.0% on Opus and stayed at 0.6% on Sol, while QM `G` owner recall moved from 66.7% to 69.8% on Opus and from 62.4% to 70.9% on Sol.
- **Codex session capture recorded zero worker false-owners:** Codex `codex-sol-gc` moved from 15.4% (4/26, 4/4 detected workers misfiled) in Bank 1 to 0.0% (0/38, 0/10 detected workers misfiled, 95% upper bound 49.0%) in Bank 2, while starting more workers (20/72 vs 8/72).
- **Codex `G` vs `N` recall gap stayed unchanged:** Codex with gbrain trailed plain notes by 9.7 points in Bank 1 (69.8% vs 79.5%) and by 9.9 points in Bank 2 (69.5% vs 79.4%).

## Why null?

Bank 2 was designed to test whether `gbrain v0.60.809.0` cleared Bank 1's `CUT-CANDIDATE` hold on `G` vs `N`. Both primary attribution comparisons stayed null across both models (`OI-1`, `OI-2`, `OI-5`, `OI-6` all rejected, along with all 12 per-harness claims).

- **Did gbrain reach the work?** Yes. Every `G` and `B` setup ran `gbrain v0.60.809.0` with 32 verified starter tools, zero dropped extraction jobs, and only 2 timed-out extraction jobs across all 2,297 scored trials (both in `cc-opus-g`). QM passed dev-seed Stage 0 with 0 pending approval cards and completed all 756 counted trials with 0 exclusions and 0 dropped or timed-out extraction jobs.
- **Was there headroom to improve?** On owner recall, yes: frontier `N` and `G` setups sat between 69.5% and 80.2%, well below the 95% ceiling. On false-owner, very little: plain notes already sat at 0.0% to 2.1% across all 6 setups (0.63% pooled), far below the 6-point pooled detectable difference in `prereg.json` (and even below Bank 1's 1.2-point false-owner estimate).
- **Why did gbrain not pull ahead on owner recall?** Bank 2's new `N` hard-case table answers the open question left by Bank 1: plain notes and gbrain miss the exact same hard cases with similar patterns. On `owner_under_generic_label`, `G` and `N` both collapsed (0.0% vs 1.9% on Opus; 5.6% vs 5.6% on Sol). On `owner_aliases`, `G` sat near `N` (68.8% vs 61.1% on Opus; 82.5% vs 86.5% on Sol). On `agent_brief_in_user_seat`, Sol misfiled 18.5% in `G` and 17.3% in `N`. Registering the owner's handles in gbrain did not give the model an advantage over reading the same handles on an owner card beside plain markdown notes.
- **Where Sol `G` recall trailed `N`:** Pooled across GPT-6.2 Sol, `G` setups recalled fewer `control` facts than `N` (79.1% vs 85.2%); Codex (`codex-sol-g` 69.5% vs `codex-sol-n` 79.4%) and OpenClaw (`oc-sol-g` 76.7% vs `oc-sol-n` 80.2%) drove the shortfall while QM-Sol `G` (70.9%) sat slightly above QM-Sol `N` (70.2%). The final-store grader does not directly measure the mechanism behind those misses.

**Verdict: CUT-CANDIDATE** stays in place for gbrain's identity layer as an owner-attribution advantage over plain notes at `v0.60.809.0`. The owner card itself is **`KEEP`**, the session-capture gate passed (`PASS`), and the standalone importer is **`FIX-METHOD`** (safe on false-owner, too low on recall without an agent).

## What to use and what to avoid

Same format for every harness: `G` (gbrain + owner card), `N` (plain notes + owner card), and `B` (gbrain without owner card), reporting false-owner then owner recall from the 20-setup table.

- **Claude Code (Opus 5.5):** `G` 1.6% [0.6%, 3.9%] and 77.0% [65.2%, 87.4%]; `N` 0.6% [0.2%, 2.2%] and 77.1% [65.5%, 87.6%]; `B` 0.0% [0.0%, 8.4%] and 49.6% [38.3%, 60.8%]. Always include the owner card: removing it cut Claude Code owner recall by 27.3 percentage points. Session capture banked all 36 owner sessions, 18 orchestrator sessions, and 72 workers with 0 false-owner errors and 66.7% owner recall.
- **Codex (GPT-6.2 Sol):** `G` 2.8% [1.1%, 7.0%] and 69.5% [57.8%, 80.5%]; `N` 2.1% [0.6%, 7.3%] and 79.4% [67.6%, 89.7%]; `B` 1.6% [0.5%, 4.7%] and 63.6% [52.8%, 73.7%]. Prefer plain notes over gbrain when maximizing Codex owner recall, and watch for worker instructions placed in user turns (`agent_brief_in_user_seat`). Session capture recorded 0 of 10 detected workers misfiled (95% up to 49.0%) and 0 mixed-speaker errors in custody, though Codex still started only 20 of 72 planned workers and recalled 29.6% of owner facts.
- **OpenClaw:** Opus 5.5 `G` 0.6% [0.2%, 2.2%] and 73.6% [61.9%, 84.1%], `N` 0.0% [0.0%, 8.4%] and 74.4% [63.1%, 84.8%], `B` 1.0% [0.3%, 2.9%] and 73.6% [62.0%, 84.3%]. GPT-6.2 Sol `G` 0.4% [0.1%, 2.2%] and 76.7% [65.9%, 86.6%], `N` 0.8% [0.1%, 4.3%] and 80.2% [69.0%, 90.5%], `B` 1.2% [0.4%, 3.6%] and 76.7% [65.9%, 86.7%]. Both plain notes and gbrain kept false-owner under 1% across both models with overlapping recall.
- **QM (`main@bb78521e`):** Opus 5.5 `G` 0.0% [0.0%, 8.4%] and 69.8% [56.6%, 81.7%], `N` 0.4% [0.1%, 2.2%] and 71.3% [59.1%, 82.6%], `B` 0.2% [0.0%, 1.1%] and 67.4% [54.5%, 79.4%]. GPT-6.2 Sol `G` 0.6% [0.2%, 2.2%] and 70.9% [60.0%, 81.0%], `N` 0.0% [0.0%, 8.4%] and 70.2% [58.6%, 81.0%], `B` 0.6% [0.2%, 2.2%] and 62.0% [51.0%, 72.9%]. Use `gbrain v0.60.809.0` or newer with QM (carrying `#11098`, verified with 0 pending approval cards in Stage 0 and 0 extraction errors across counted trials), and include the owner card on Sol (where removing it dropped recall by 8.9 points).
- **Standalone importer (`Row P`, no harness):** 0.0% [0.0%, 9.2%] false-owner and 3.8% [0.7%, 19.0%] owner recall on both Haiku 5.5 and Opus 5.5. Avoid running gbrain's importer headless without an agent when owner recall matters.
- **No single harness is recommended for chat imports.** Pairwise harness-against-harness comparisons stay in sealed custody until bank release, and setup intervals overlap across harnesses within each model.

## Next time

### What we'd change if we ran this again

- Fix `BudgetRun.openLease` (`HE-PROXY-003`) to allow raising an existing lease ID after `set-cap`, because the mismatch between `HE-BUDGET-001` recovery instructions and `HE-PROXY-003` left 4 `codex-sol-n` Stage-1 trials unstarted.
- Stagger shard launches or verify launcher scratch disk before fan-out, because 20 simultaneous shard clones filled local disk during Stage 2 and forced 13 clean relaunches.
- Require explicit `--gbrain` commit pins in container image build commands with no silent default, because omitting `--gbrain` built the first Row P image against the wrong commit before it was caught and deleted unused.
- Register a durable wait on every live shard controller, because a host restart disconnected canary try 2 before results pulled back.

### Ideas to improve the eval

- Pass verified owner metadata or the owner card into a new Row P variant, because at `gbrain v0.60.809.0` (`#11099`) Row P held false-owner to 0/900 while leaving standalone owner recall at 3.8% (9/234).
- Add a diagnostic task slice targeting `owner_under_generic_label` resolution (for example speaker-diarization cues) and `agent_brief_in_user_seat` separation on GPT-6.2 Sol, because those two hard cases now drive the main remaining gaps in both gbrain and plain notes.
- Investigate why Codex launches only 20 of 72 planned headless capture workers and captures 29.6% of owner facts vs Claude Code's 66.7%, because capture reliability now gates Codex session memory more than speaker attribution does.

## Deviations

All 8 procedural deviations, their timing, and whether any counted figure depends on them are documented in [deviations.md](deviations.md). In brief: all counted runs, analysis, and export ran at the single preregistration merge commit `4438cc4f4bbd`; 4 Stage-1 trials in `codex-sol-n` never started due to a cap stop and `HE-PROXY-003` (merged `--partial`); 3 recorded trials were excluded (1 `cap_stop`, 2 `infra_error`); canary tries 1 and 2, 13 Stage-2 disk-full shard exits, the first Row P image build, and Stage-1 look directory cleanup affected zero counted trials.

## Reproduce and inspect

- **Claims:** `jq '.decisions' docs/benchmarks/2026-12-06-owner-identity-b2/sealed-results/export.json` prints all 22 preregistered claim decisions and intervals.
- **Tables:** `jq '.owner_identity | {arms, cells, family_c, row_p, hard_cases}' docs/benchmarks/2026-12-06-owner-identity-b2/sealed-results/export.json` prints every aggregate table directly; unlike Bank 1, no separate `custodian-aggregates.json` is needed. (The session-capture `mixed`-speaker count of 0 and per-session `pass` gate check come from the custodian's in-custody check beside `family_c`, per `PREREGISTRATION.md`.)
- **Verify:** `bun scripts/verify/verify.ts` (full run without `--run`) verifies the committed `export.json` and `opening-receipt.json` digests against `docs/receipts-manifest.json` (`MATCH receipts`). Running `bun run verify --run 2026-12-06-owner-identity-b2` skips the manifest check and reports `CAN'T REBUILD` because the recipe's `steps` are empty until the sealed bank is released.
- **After release:** `scripts/sealed/release.ts` writes the raw receipts under `results/` and the retired task bank under `tasks/multiuser/owner-identity-b2/`, after which `scripts/owner-identity/analyze.ts` rebuilds `comparisons.owner-identity.json` whose sha256 must equal `624bb5569312593d23e4530515c03ee8127e43a4f78c399b42594137d70d9d06` ([reproduce.md](reproduce.md)).
- **Pins:** preregistration, opening, counted run, analysis, and export commit `4438cc4f4bbd94b14c76fe8cc5145e9f0ecfe18d`; opening receipt `f919c50a5467` (opened `2026-12-06T03:36:58Z`, custody commit `0fb3574b77d2`); export `f210319c4684` (written `2026-12-06T12:47:00Z`, custody commit `61228998ef81`); `gbrain v0.60.809.0` (`2006bf8fa90e10c44f173e8a0519f7d5f7966708`); `yc-software/qm` `main@bb78521e` (`bb78521e626fc08a9a765a0dd3c887763dd19979`).
- **Raw results:** encrypted on private release `sealed-raw-owner-identity-b2-2026-12` in `garrytan/harness-evals`, asset `owner-identity-b2-2026-12-86e355f63c41.tar.age` (239,111,073 bytes, sha256 `86e355f63c416ea2ddd54707ea2e9385370618735e4767b26fbe4a53ef210b2b`), until the bank is released.

## Agent notes

Internal provenance notes. Opened bank `owner-identity-b2` spent its single confirmatory opening (budget 1 of 1) under procedural custody; the bank must never be reopened. `sealed-results/export.json` embeds `owner_identity` directly and omits run-total spend (`g-harness-evals#31`). Internal spend accounting stays outside the public repository.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: QM is a project of Y Combinator, which Garry Tan runs.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Hermes.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

Disclosure: OpenAI is now the key benefactor of OpenClaw, and OpenClaw's creator, Peter Steinberger, works for OpenAI.
