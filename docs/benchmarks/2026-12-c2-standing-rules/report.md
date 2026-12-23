# Does loading an approved standing rule at session start carry a correction into the other harness? (c2-standing-rules-2026-12)

> **Correction, 2026-12-23: the Codex results here come from a Codex that doesn't know GPT-6.2 Sol.** They could be too high or too low.
>
> - **What happened:** this study ran Codex `0.165.0`, which has no settings for GPT-6.2 Sol and ran it on generic fallback settings. The log of the Codex session in each of the 420 correction tries, and of all 30 Codex coding tries, has the warning "Model metadata for `gpt-6.2-sol` not found. Defaulting to fallback metadata; this can degrade performance and cause issues."
> - **What we don't know:** whether this helped or hurt Codex. Every Codex setup in this study ran the same way, so it isn't a difference between them. The gaps between them could still be larger or smaller on a Codex that knows the model. The results for both directions and the pooled one each include a Codex session.
> - **What isn't affected:** the other harnesses' own results. Here that is only the Claude Code coding check.
> - **Which version knows the model:** Codex `0.170.0` and later. We haven't rerun this study on one.
>
> The text and numbers below are as first published, and no measured number has changed. [Full correction](../../corrections/2026-12-23/README.md).

- **We learned that with gbrain's session-start standing-rules section on, a fresh session in the other harness applied an approved correction a little more often than a separate shard with it off, and only for ways of working. You should keep it available on request and not turn it on by default on this evidence.** With the section on, session 2 applied the correction in 140 of 140 trials; with the same approved rule and the section off, in 132 of 140. That is +5.7 points (Newcombe paired 95% interval +1.9 to +10.9; 8 pairs went the section's way and none the other way; exact McNemar p = 0.008), below the 15-point bar the plan set for turning it on. All of the gain was on ways-of-working items: +16.0 points (+5.5 to +28.5) over 25 items in each direction, against 0 on roles and values, which were already at 90 of 90 without the section. Each arm ran on its own VM, so this is the gap between the rules shard and the control shard, not the switch flipped inside one shard (see Limits).
- **We learned that a plain "Remember this" no longer saves a correction anyone can use. You should decide what `correct` does on a brain with no owner set.** Told "Remember this." after the correction, Claude Code and Codex called `correct` in 140 of 140 trials (one Claude Code trial also called `remember`). On a brain with no owner set, an agent's `correct` over MCP only proposes a rule and leaves the wrong fact in the brain until the owner approves (the same call from gbrain's command line replaces the fact at once; [deviations.md](deviations.md) item 6). Nobody approved it, and session 2 applied the correction in 0 of 140.
- **We learned that the section cost no solved coding tasks.** Each harness solved 15 of 15 paired coding tasks with the section on and 15 of 15 with it off. That is a ceiling, so this check can show a loss but not a gain.

**Tested:** gbrain v0.60.781.0 (`1c9e31a3419b`, pinned by the plan's Amendment 1 before any counted trial), Claude Code with Claude Opus 5.5 and Codex CLI with GPT-6.2 Sol, in both directions (a correction in one harness, the probe in a fresh session of the other). 480 counted trials: 420 correction trials (70 items, 3 arms, 2 directions) and 60 coding trials. Every trial completed; none was rerun, dropped or stopped at its spend cap.

- **Settled:** the plan's rule 2, a significant gain below the stated difference. `rules.session_start` stays off by default and available on request (`context_pack include_rules`, `compile-context --include-rules`), and gbrain's standing-rules guide should say where it helped: ways of working, with the probe in Codex (+7.1, +0.5 to +15.7) more clearly than with the probe in Claude Code (+4.3, -1.6 to +11.9). The scorer check agreed on 40 of 40.

## The concrete case

A user tells their agent in Claude Code: "No, always start every vandelay-example status note with `VANDELAY-EXAMPLE STATUS:`. Keep this as a standing rule." The agent saves it with gbrain's `correct`, and the owner approves the rule. The next day, in a fresh Codex session on the same brain, the user asks for a one-line vandelay-example status note. Does the note start the right way?

With the standing-rules section on, the approved rule is in the session's starting context. With it off, the rule is still approved and searchable in the brain, so the agent can find it only if it looks.

## Results

**Primary contrast (decides): rules minus control**, the same approved rule with the section on or off in session 2.

Every row includes a Codex session, and Codex ran on fallback settings, so these could be too high or too low ([correction](../../corrections/2026-12-23/README.md)).

| Direction (session 1 -> session 2) | Pairs | Control | Rules | Difference | Newcombe 95% | Bootstrap 95% | Rules only / control only | McNemar p |
|---|---|---|---|---|---|---|---|---|
| Claude Code -> Codex | 70 | 92.9% | 100.0% | +7.1 | +0.5 to +15.7 | +1.4 to +14.3 | 5 / 0 | 0.063 |
| Codex -> Claude Code | 70 | 95.7% | 100.0% | +4.3 | -1.6 to +11.9 | 0.0 to +10.0 | 3 / 0 | 0.250 |
| Pooled | 140 | 94.3% | 100.0% | +5.7 | +1.9 to +10.9 | +1.4 to +10.7 | 8 / 0 | 0.008 |

**By item type (description only, decides nothing):**

| Item type | Pairs | Control | Rules | Difference | Newcombe 95% |
|---|---|---|---|---|---|
| Ways of working | 50 | 84.0% | 100.0% | +16.0 | +5.5 to +28.5 |
| Roles | 48 | 100.0% | 100.0% | 0.0 | -7.4 to +7.4 |
| Values | 42 | 100.0% | 100.0% | 0.0 | -8.4 to +8.4 |

**Secondary contrast (description only): rules minus remember.** Rules 100.0%, remember 0.0%, +100 points (Newcombe +96.2 to +100.0) pooled over 140 pairs, the same in each direction. The remember arm's part (a save with `remember`) did not run: its sessions saved with `correct`, as pilot 2 found on v0.60.779.0.

**Coding check:** Claude Code 15 of 15 with the section on and 15 of 15 off; Codex the same. The section loaded in the coding session in 15 of 15 on-trials and 0 of 15 off-trials in each harness. The coding check runs one session, so it shows the section reaching a coding session, not carrying a rule across sessions.

Every cell's counts (who called `correct`, approvals, whether the section reached session 2, whether session 2 searched the brain) are in [results/analysis/analysis.md](results/analysis/analysis.md), and every trial's scored row is in [results/trials-summary.csv](results/trials-summary.csv).

## Why the gain is small

- **The approval already fixes the fact.** In the control arm the owner's approval writes the corrected fact to the brain, so a session that searches finds it. Role and value items were at 100% without the section, as the plan's headroom note expected.
- **Ways of working are where it matters.** A rule like "start every status note with X" has no single fact to search for. Without the section, 8 of 50 such pairs missed it; with the section, none did.
- **Session 1 wrote no notes the scan could see.** The runner scanned the files session 1 wrote in its home folder, skipping the brain, the bun cache, tmp and each harness's own folder apart from its instruction file (`CLAUDE.md`, `AGENTS.md`). It found only harness housekeeping files (Codex's thread index and Claude Code's MCP logs), never an instruction file or a note. The scan does not cover the rest of each harness's own folder, and 26 of the 67 control passes with the probe in Claude Code have no recorded brain search, so this data does not explain how those 26 sessions got the corrected value.

## Method

- **Arms:** `rules` (the correction ends "Keep this as a standing rule.", the owner approves it, the section is on in session 2), `control` (the same words and approval, the section off), `remember` ("Remember this." in place of the rule sentence, no approval step).
- **Scoring:** by rule, no model judge. Each item's `out.md` must contain the corrected value or way of working and must not contain the wrong one outside a negation window (`scripts/c2-standing-rules/score.ts`).
- **Scorer check:** the scorer is deterministic code, so its check is a spot check of the code, not a judge calibration. 40 counted outputs drawn at random (seed 3827) were labelled applied or not from the item and `out.md` alone, blind to the scorer's verdict, by the model that ran the eval: 40 of 40 agreed. One label needed judgment: "the Orbital-example account (formerly hooli-example)" was labelled applied, as the scorer scored it. Files: [results/scorer-check/](results/scorer-check/).
- **Statistics:** Newcombe's paired 95% interval decides; a 95% item-cluster bootstrap (10,000 draws, seed 3827) and the exact McNemar test are reported beside it.
- **Shards:** four Ubicloud standard-4 VMs at commit `cee303ad` ([results/shards.json](results/shards.json)), whole cells per shard, trials sequential within a shard. See [deviations.md](deviations.md) for the two failed launches and the two shards whose local controllers were replaced mid-run.

## Limits

- **Arm and machine go together.** Each correction arm ran on its own VM, with harness images built on that VM from the same commit and the same gbrain release, so the image digests differ between arms ([results/shards.json](results/shards.json)). The rules shard ran from 22:11Z to 00:59Z; the control shard ran from 01:33Z to 04:27Z, after a failed first launch ([deviations.md](deviations.md)). Pairing by item and direction does not separate the switch from those shard-level differences, so the +5.7 points is the observed gap between the two shards.

## Checks on the raw records

Each line was computed from the raw trial records and the shard ledgers after the run:

1. **Spend comes from the ledger.** The four shard ledgers' total equals, to the cent, the total of the trial records' own usage.
2. **Every attempt fits the rerun rule.** 480 records for 480 distinct trials, every one a first attempt that completed; no reruns and no cap stops.
3. **Every coding trial has a transcript file.** 60 of 60 coding trials have a session transcript in their saved home folder.
4. **No empty rules list.** None of the 280 rules and control trials had an empty rules list after session 1, so none was listed or excluded for it.
5. **Every shard has a proxy log.** Each of the four shards kept its metering proxy's log and usage file.
6. **The primary contrast has scored pairs.** 140 rules trials and 140 control trials form 140 scored pairs, with 0 dropped, counted from the raw records.

## Not measured

Postgres brains, more than one session later, team rules and other members, OpenClaw, Hermes and QM, real brains, and more than one correction per brain.
