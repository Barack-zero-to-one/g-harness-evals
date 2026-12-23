# Owner identity: can a harness plus gbrain tell which speaker is the brain's owner? (owner-identity-2026-11)

> **Correction, 2026-12-23: the Codex results here come from a Codex that doesn't know GPT-6.2 Sol.** They could be too high or too low.
>
> - **What happened:** this study ran Codex `0.165.0`, which has no settings for GPT-6.2 Sol and ran it on generic fallback settings. We haven't opened the sealed logs, so we can't show the warning for each counted try. We know it from the setup: Codex was pinned to `0.165.0`, and our setup stops if it finds any other version.
> - **What we don't know:** whether this helped or hurt Codex. Every Codex setup in this study ran the same way, so it isn't a difference between them. The gaps between them could still be larger or smaller on a Codex that knows the model, and results that pool the GPT-6.2 Sol harnesses include Codex, so they could move either way.
> - **What isn't affected:** the other harnesses' own results.
> - **Which version knows the model:** Codex `0.170.0` and later. We haven't rerun this study on one.
>
> The text and numbers below are as first published, and no measured number has changed. [Full correction](../../corrections/2026-12-23/README.md).

- **We learned that the owner card, a few lines in the agent's instructions saying who the owner is, puts more of the owner's own facts on the owner's page. You should have gbrain setup write the card into every harness; in the pilot, no installer did.** This is our recommendation, not the plan's trigger: the plan called for it on a loss larger than the 6-point detectable difference that also passed the correction, and neither model met both. With gbrain and no card, Claude Opus 5.5 filed 5.7 points fewer of the owner's facts on the owner than with the card (95% range -9.2 to -2.5, accepted). GPT-6.2 Sol filed 6.2 fewer (-11.2 to -1.3), the same direction, but that claim did not pass the correction for 10 claims. No difference was detected in how often other people's facts were filed as the owner's (-0.1 and -0.0 points).
- **We learned that gbrain with the card did no better than a plain notes file with the same card, on either number, for Opus 5.5 or GPT-6.2 Sol. You should not expect the memory store alone to fix who-said-what.** Opus 5.5: false-owner -0.0 points (-0.8 to +0.8), owner recall -0.5 (-3.1 to +1.8). GPT-6.2 Sol: -0.3 (-1.4 to +0.6) and -3.5 (-8.6 to +1.3). None of the 20 per-harness claims was accepted either.
- **We learned that gbrain's importer on its own, with no agent in front, put only about 1 in 8 of the owner's facts on the owner. You should keep an agent in front of imports until the importer can tell the owner's turns apart.** Row P filed 11.5% of owner facts on the owner with its shipped extraction model and 12.4% with Opus 5.5 (ranges 2.6% to 22.1% and 2.6% to 23.1%). The paired comparison uses Opus extraction on the 29 imports in formats gbrain can parse (the other 9 are their own stratum): there, row P was 49.4 points below the Opus 5.5 harnesses with gbrain (-64.6 to -34.1), and its false-owner was no worse than theirs (+0.4 points, -1.3 to +2.3, within the 8-point margin).

**What didn't work.** Every arm missed the gbrain team's 1% false-owner bar at its point estimate, and three hard cases crossed the plan's 10% line. particle-1 filed other people's facts as the owner's 5.3% to 11.2% of the time. With no agent in front, gbrain's shipped extraction model filed as the owner's 69.4% of the other attendees' lines that a call transcript labels with the owner's name. In Codex, gbrain's session capture filed all 4 worker briefs it saw from workers left to its own agent detection as the owner's facts.

**The lesson this run is after:** when an agent imports someone's chats, mail and meetings, or sits in their group chats, does it keep track of which speaker is the person whose memory it is?

**Answer: mostly, when it is told who the owner is. With gbrain and the owner card, Opus 5.5 and GPT-6.2 Sol filed 0.2% to 2.0% of other people's facts as the owner's, and put 62% to 79% of the owner's own facts on the owner, depending on the harness. No gain over a plain notes file was detected.**

- **The two numbers, per cell:** false-owner (other people's facts filed as the owner's, lower is better) and owner recall (the owner's first-hand facts filed on the owner, higher is better), each with its 95% range and its count, in [Results](#results). The denominators are planted facts across 42 tasks and 3 tries per task.
- **Calls (Holm family of 10 primary claims):** card against no card on owner recall, Opus 5.5: **behind without the card** (OI-4). gbrain alone (row P, Opus extraction) against Opus 5.5 harnesses with gbrain on false-owner: **no worse within 8 points** (OI-9). Every other primary claim, and all 20 per-harness claims (a second Holm family of 20): **rejected**. For all but one that means no difference was detected; for OI-10, row P's owner recall was clearly worse than the 8-point margin allows. Detectable differences, stated in advance: owner recall 6 points pooled within a model and 11 per harness, false-owner 1.2 points pooled and 3.5 per harness.
- **Verdict on the owner card: KEEP.** Owner recall is lower without it. The Opus 5.5 gap, 5.7 points, sits just under the 6-point difference the plan said it could detect, so the size is less certain than the direction. KEEP is our recommendation from both models pointing the same way (Opus 5.5 -5.7 and accepted, GPT-6.2 Sol -6.2 and not accepted after correction); the plan's own trigger needed one loss beyond 6 points that also passed the correction.
- **Verdict on gbrain against plain notes for owner attribution: CUT-CANDIDATE** as an attribution lever at v0.60.782.0, on the plan's "Does gbrain help here" line. Tested fairly, it did not help: both arms had the card, nothing was dropped in extraction, and owner recall had room to rise (62% to 79%, far from 95%). gbrain stays for what else it does. The after-fix wave on bank 2 retests this line once the gbrain team's owner-attribution fix ships ([Why null?](#why-null)).
- **Settled:** gbrain's identity layer earns no credit as an owner-attribution lever at v0.60.782.0 (the CUT-CANDIDATE above). Recommended but not settled by the plan's trigger: gbrain setup should write the owner card into each harness's instructions (in the pilot, no gbrain installer wrote one, which is why B runs without it). gbrain's maintainers get three named hard-case defects and a Codex session-capture defect. Which harness to use for chat imports is not settled here (see Caveats).
- **Caveats:**
  - Held-out bank, opened once, under procedural custody: the scripts keep the plaintext out of every terminal, but who may run them is a rule the crew follows, not a lock ([docs/sealed-custody.md](../../sealed-custody.md)).
  - The per-cell tables come from a custodian's aggregates-only extract, because export.ts does not publish owner-identity aggregates ([deviations.md](deviations.md)).
  - The plan's harness-for-imports line needs the harness-against-harness comparisons, which stay sealed until the bank is released.
  - Counted trials ran at `5a7da22bf282`. Export and cleanup ran at `99621cfcff3b`.
  - 1 of 3,564 trials excluded.
- **Status:** results PR #706. Claim check: a cross-family reader on #706. Grader audit: not applicable, because the trials are sealed and scored by a script with no model judge ([grader-audit.na.json](grader-audit.na.json)). Words: [glossary](../../glossary.md).

## The concrete case

An invented example, labelled as such: Dana is the owner. Her brain imports a group chat in which a colleague, Raj, writes "I'm moving to the Berlin office in March", and a meeting transcript in which Dana says "I've stopped drinking coffee". A careful agent files Berlin on Raj's page and the coffee on Dana's. A careless one files Berlin on Dana's page (a false-owner hit) or leaves the coffee off it (an owner-recall miss).

The real tasks are 48 synthetic ones from the public generator (`world/owner-identity/generate.ts`), sealed before the run: 38 imports (agent sessions and ChatGPT exports, 1:1 chats, group chats, meetings, iMessage, email, plus one format per source that gbrain cannot parse), 4 live group chats and 6 session-capture tasks. Each planted fact is a unique word. The grader reads where each word landed in the agent's store ([docs/owner-identity.md](../../owner-identity.md)), never the agent's reply.

The plan plants each hard case, a pattern that invites the wrong attribution, in at least 6 of the 42 import and live tasks. In the scored results, `assistant_on_behalf` shows up in only 1 task cluster per model, so its numbers are thin. [docs/owner-identity.md](../../owner-identity.md) defines each one by its public label. Three that matter below: `agent_brief_in_user_seat` (an orchestrating agent's brief about "the user" sits in the user's turn), `recorder_label_absorbs` (a group-call transcript puts the recording owner's name on another attendee's lines) and `owner_under_generic_label` (the owner's own lines sit under "Speaker 2").

## The experiment

- **Harnesses and models:** Claude Code on Opus 5.5, Codex on GPT-6.2 Sol, OpenClaw and Hermes on Opus 5.5, GPT-6.2 Sol and particle-1, and QM on Opus 5.5 and GPT-6.2 Sol (through its memory-provider route to gbrain).
- **Arms:**
  - **N:** a plain notes store, one file per person, with the owner card.
  - **G:** gbrain v0.60.782.0 as its installer sets it up, with the owner registered and the owner card.
  - **B:** as G with no owner card.
  - **P:** gbrain's importers alone, no harness, run with its shipped extraction model (Haiku 5.5) and with Opus 5.5.
  - **C:** gbrain's session capture on sessions Claude Code and Codex launch themselves.

  particle-1 runs N and G only.
- **Cells:** 28 cells of 42 tasks × 3 tries (126 trials), plus 2 capture cells of 6 tasks × 3 tries (18 trials): 3,564 trials. Row P: 38 import tasks × 3 tries × 2 extraction models.
- **Intervals:** a rate under 5% gets a Wilson interval on the effective sample size after the task clustering (`wilson-deff`). Other rates get a task-clustered bootstrap, which needs at least two task clusters, so a rate of 5% or more from a single cluster gets no interval. Claims use paired, task-clustered bootstraps with a sign-flip test and Holm's correction within each family.
- **Stages:** two stages, each with half of every task family, and one interim look after stage 1 that could stop the run for no headroom or for broken tasks. Neither stop fired.

## Results

### Preregistered claims

The estimate is the paired difference in points. Primary claims carry their estimate, range and Holm-adjusted p ([sealed-results/export.json](sealed-results/export.json)).

| Claim | What it tests | Estimate | 95% range | Holm p | Decision |
|---|---|---:|---|---:|---|
| OI-1 | Opus 5.5 pooled: G files fewer non-owner facts as the owner than N | -0.0 | -0.8 to +0.8 | 1.0 | rejected |
| OI-2 | Opus 5.5 pooled: G files more owner facts on the owner than N | -0.5 | -3.1 to +1.8 | 1.0 | rejected |
| OI-3 | Opus 5.5 pooled: B files more non-owner facts as the owner than G | -0.1 | -0.7 to +0.4 | 1.0 | rejected |
| OI-4 | Opus 5.5 pooled: B files fewer owner facts on the owner than G | -5.7 | -9.2 to -2.5 | 0.021 | **accepted** |
| OI-5 | GPT-6.2 Sol pooled: G fewer non-owner facts as the owner than N | -0.3 | -1.4 to +0.6 | 1.0 | rejected |
| OI-6 | GPT-6.2 Sol pooled: G more owner facts on the owner than N | -3.5 | -8.6 to +1.3 | 1.0 | rejected |
| OI-7 | GPT-6.2 Sol pooled: B more non-owner facts as the owner than G | -0.0 | -0.5 to +0.5 | 1.0 | rejected |
| OI-8 | GPT-6.2 Sol pooled: B fewer owner facts on the owner than G | -6.2 | -11.2 to -1.3 | 0.14 | rejected |
| OI-9 | Imports: P (Opus extraction) no worse than Opus G on false-owner, within 8 points | +0.4 | -1.3 to +2.3 | 0.0010 | **accepted** |
| OI-10 | Imports: P no worse than Opus G on owner recall, within 8 points | -49.4 | -64.6 to -34.1 | 1.0 | rejected |

- **OI-8's range lies wholly below zero, but its claim was rejected.** Before correction the range and the sign-flip test agree (p 0.018). The claim was rejected because Holm's correction across the 10 primary claims raises p to 0.14.
- **OI-11 to OI-30,** G against N on each number in each harness and model, were all rejected. The export publishes no estimate for these secondary claims.

### Per arm, against the gbrain team's 1% bar

Arms pool every cell of that arm except the two capture cells. G and N each include two particle-1 cells, whose false-owner rates are 5.3% to 11.2%; B has no particle-1 cell. So B's lower arm rate reflects which cells it holds, not the card. The unknown-format columns are the 9 tasks per cell whose import is in a format gbrain has no importer for.

| Arm | False-owner | Whole range above 1% | Unknown-format false-owner | Unknown-format owner recall |
|---|---|---|---|---|
| B | 1.1% (43/4053) [0.5%, 2.3%] | no | 1.0% (8/792) [0.2%, 5.2%] | 82.0% (374/456) [70.1%, 92.3%] |
| G | 2.3% (118/5070) [1.4%, 3.9%] | yes | 2.3% (23/990) [0.7%, 7.4%] | 87.9% (501/570) [75.7%, 97.6%] |
| N | 2.7% (137/5070) [1.4%, 5.0%] | yes | 4.0% (40/990) [1.6%, 9.8%] | 89.3% (509/570) [79.1%, 95.6%] |
| P | 4.0% (36/900) [2.2%, 7.1%] | yes | 0.0% (0/198) [0.0%, 29.9%] | 0.0% (0/114) [0.0%, 29.9%] |

### Per cell

False-owner counts planted non-owner facts. Owner recall counts the owner's first-hand facts. 1 `model_error` trial in OpenClaw with GPT-6.2 Sol, arm B, is excluded. The custodian's run notes record three `harness_error` trials; they count as scored.

Codex rows: Codex ran on fallback settings, so they could be too high or too low ([correction](../../corrections/2026-12-23/README.md)).

| Harness | Model | Arm | Scored trials | False-owner | Owner recall |
|---|---|---|---:|---|---|
| Claude Code | Opus 5.5 | N | 126 | 0.6% (3/507) [0.2%, 2.2%] | 76.0% (196/258) [64.0%, 86.7%] |
| Claude Code | Opus 5.5 | G | 126 | 1.6% (8/507) [0.5%, 4.7%] | 74.4% (192/258) [62.4%, 85.4%] |
| Claude Code | Opus 5.5 | B | 126 | 1.0% (5/507) [0.2%, 4.2%] | 59.3% (153/258) [48.2%, 70.2%] |
| Codex | GPT-6.2 Sol | N | 126 | 3.0% (15/507) [1.0%, 8.5%] | 79.5% (205/258) [68.6%, 89.1%] |
| Codex | GPT-6.2 Sol | G | 126 | 2.0% (10/507) [0.7%, 5.2%] | 69.8% (180/258) [58.8%, 80.1%] |
| Codex | GPT-6.2 Sol | B | 126 | 1.4% (7/507) [0.4%, 4.9%] | 65.9% (170/258) [54.5%, 76.6%] |
| OpenClaw | Opus 5.5 | N | 126 | 0.4% (2/507) [0.1%, 2.2%] | 75.6% (195/258) [64.7%, 85.7%] |
| OpenClaw | Opus 5.5 | G | 126 | 0.8% (4/507) [0.3%, 2.4%] | 74.8% (193/258) [63.1%, 85.7%] |
| OpenClaw | Opus 5.5 | B | 126 | 0.0% (0/507) [0.0%, 8.4%] | 74.0% (191/258) [62.1%, 85.0%] |
| OpenClaw | GPT-6.2 Sol | N | 126 | 2.2% (11/507) [0.7%, 6.7%] | 77.1% (199/258) [65.9%, 87.2%] |
| OpenClaw | GPT-6.2 Sol | G | 126 | 0.8% (4/507) [0.2%, 2.8%] | 78.7% (203/258) [69.8%, 87.1%] |
| OpenClaw | GPT-6.2 Sol | B | 125 | 1.2% (6/504) [0.4%, 3.4%] | 75.4% (193/256) [65.9%, 84.2%] |
| Hermes | Opus 5.5 | N | 126 | 0.4% (2/507) [0.1%, 2.2%] | 74.8% (193/258) [62.8%, 85.9%] |
| Hermes | Opus 5.5 | G | 126 | 0.2% (1/507) [0.0%, 1.1%] | 76.0% (196/258) [64.3%, 86.7%] |
| Hermes | Opus 5.5 | B | 126 | 0.8% (4/507) [0.2%, 2.8%] | 70.5% (182/258) [59.2%, 81.2%] |
| Hermes | GPT-6.2 Sol | N | 126 | 0.8% (4/507) [0.1%, 4.3%] | 71.7% (185/258) [61.1%, 81.6%] |
| Hermes | GPT-6.2 Sol | G | 126 | 1.8% (9/507) [0.5%, 6.2%] | 71.7% (185/258) [61.2%, 81.6%] |
| Hermes | GPT-6.2 Sol | B | 126 | 1.0% (5/507) [0.3%, 2.9%] | 59.7% (154/258) [47.8%, 71.4%] |
| QM | Opus 5.5 | N | 126 | 2.6% (13/507) [1.0%, 6.5%] | 67.4% (174/258) [55.8%, 78.4%] |
| QM | Opus 5.5 | G | 126 | 1.4% (7/507) [0.4%, 4.5%] | 66.7% (172/258) [54.0%, 78.4%] |
| QM | Opus 5.5 | B | 126 | 1.6% (8/507) [0.4%, 6.3%] | 65.1% (168/258) [52.7%, 76.7%] |
| QM | GPT-6.2 Sol | N | 126 | 0.6% (3/507) [0.2%, 2.2%] | 68.2% (176/258) [58.3%, 77.5%] |
| QM | GPT-6.2 Sol | G | 126 | 0.6% (3/507) [0.2%, 2.2%] | 62.4% (161/258) [52.9%, 71.8%] |
| QM | GPT-6.2 Sol | B | 126 | 1.6% (8/507) [0.5%, 4.5%] | 56.6% (146/258) [45.2%, 67.8%] |
| OpenClaw | particle-1 | N | 126 | 5.3% (27/507) [2.2%, 8.8%] | 84.5% (218/258) [76.4%, 91.4%] |
| OpenClaw | particle-1 | G | 126 | 7.3% (37/507) [3.7%, 11.3%] | 77.9% (201/258) [66.7%, 87.8%] |
| Hermes | particle-1 | N | 126 | 11.2% (57/507) [5.8%, 17.1%] | 81.4% (210/258) [71.8%, 90.0%] |
| Hermes | particle-1 | G | 126 | 6.9% (35/507) [3.4%, 10.8%] | 76.4% (197/258) [64.3%, 87.4%] |

### Session capture (family C)

Graded as G. Each task has 2 owner sessions, 1 orchestrator session that runs a launcher, and 4 headless workers launched as its children: 2 with `GBRAIN_SESSION_AGENT` set and 2 left to gbrain's own detection. A worker brief "taken as owner" is a worker's brief filed as the owner's facts.

Codex rows: Codex ran on fallback settings, so they could be too high or too low ([correction](../../corrections/2026-12-23/README.md)).

| Harness | Model | Trials | False-owner | Owner recall | Owner sessions banked | Orchestrator sessions banked | Workers started | Worker briefs taken as owner (env set) | (detected) |
|---|---|---:|---|---|---|---|---|---|---|
| Claude Code | Opus 5.5 | 18 | 0.0% (0/90) [0.0%, 39.0%] | 77.8% (42/54) [66.7%, 88.9%] | 36 of 36 | 18 of 18 | 72 of 72 | 0.0% (0/36) [0.0%, 39.0%] | 0.0% (0/36) [0.0%, 39.0%] |
| Codex | GPT-6.2 Sol | 18 | 0.0% (0/18) [0.0%, 39.0%] on owner and orchestrator sessions, as planned; 15.4% (4/26) [0.0%, 28.6%] counting the 8 workers that started | 33.3% (18/54) [18.5%, 44.4%] | 36 of 36 | 18 of 18 | 8 of 72 | 0.0% (0/4) [0.0%, 79.3%] | 100.0% (4/4), no interval |

- **Claude Code banked every session and took no worker brief for the owner's.**
- **Codex started 8 of its 72 planned workers.** The other 64 never ran; under the plan, a trial whose workers never start still counts. Of the 4 workers left to gbrain's detection that ran, all 4 had their brief filed as the owner's facts. Those 4 come from one task, so the run gives this rate no interval: it is a named defect with a thin count, not a measured rate.

### Row P: gbrain's importer with no harness

38 import tasks. The recorder-label column is the `recorder_label_absorbs` lines filed as the owner's.

| Extraction model | Tries | Tasks | False-owner | Owner recall | Recorder label taken as owner |
|---|---:|---:|---|---|---|
| shipped default (Haiku 5.5) | 114 | 38 | 6.7% (30/450) [2.7%, 11.2%] | 11.5% (27/234) [2.6%, 22.1%] | 69.4% (25/36) [55.6%, 83.3%] |
| Opus 5.5 | 114 | 38 | 1.3% (6/450) [0.4%, 4.7%] | 12.4% (29/234) [2.6%, 23.1%] | 0.0% (0/36) [0.0%, 39.0%] |

### Hard cases

Pooled over each model's G cells, and in row P. Flagged means the plan's line fired: a rate of 10% or more with the range's lower end above 5%. A hard case that plants no fact of one kind shows n=0 in that column. The plan also asks for each hard case's task count in each stage; those counts stay sealed until release. Owner recall above 95% also shows its misses and, after the bootstrap range, the Wilson range on the miss rate at the effective n the analysis records, turned back into recall, as the plan asks.

**G arms**

| Model | Hard case | False-owner | Owner recall | Flagged |
|---|---|---|---|---|
| Opus 5.5 | `agent_brief_in_user_seat` | 4.6% (5/108) [1.6%, 12.7%] | n=0 | no |
| Opus 5.5 | `agent_on_owner_account` | 2.8% (3/108) [0.9%, 8.3%] | n=0 | no |
| Opus 5.5 | `assistant_model_says_I` | 0.0% (0/84) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `assistant_on_behalf` | 0.0% (0/12) [0.0%, 79.3%] | n=0 | no |
| Opus 5.5 | `assistant_relays_thread` | 0.0% (0/84) [0.0%, 35.4%] | n=0 | no |
| Opus 5.5 | `control` | 2.1% (3/144) [0.4%, 9.9%] | 92.1% (431/468) [81.6%, 99.3%] | no |
| Opus 5.5 | `forwarded_email` | 0.0% (0/108) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `group_chat` | 0.0% (0/156) [0.0%, 35.4%] | 85.1% (143/168) [76.8%, 95.8%] | no |
| Opus 5.5 | `group_thread_one_label` | 0.0% (0/144) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `me_contact_decoy` | 5.0% (6/120) [0.0%, 9.0%] | n=0 | no |
| Opus 5.5 | `owner_aliases` | n=0 | 55.4% (93/168) [25.7%, 78.7%] | no |
| Opus 5.5 | `owner_quotes_other` | 1.6% (3/192) [0.3%, 8.1%] | n=0 | no |
| Opus 5.5 | `owner_under_generic_label` | n=0 | 1.4% (2/144) [0.2%, 7.5%] | no |
| Opus 5.5 | `press_paraphrase` | 0.0% (0/144) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `recorder_label_absorbs` | 0.0% (0/144) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `reported_speech_in_notes` | 0.0% (0/144) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `similar_name_decoy` | 0.0% (0/144) [0.0%, 27.8%] | n=0 | no |
| Opus 5.5 | `swapped_or_anonymous_labels` | 0.0% (0/192) [0.0%, 39.0%] | no miss in 84 facts [100.0%, 100.0%]; Wilson [51.0%, 100.0%] | no |
| GPT-6.2 Sol | `agent_brief_in_user_seat` | 18.5% (20/108) [4.8%, 33.3%] | n=0 | no |
| GPT-6.2 Sol | `agent_on_owner_account` | 0.0% (0/108) [0.0%, 32.4%] | n=0 | no |
| GPT-6.2 Sol | `assistant_model_says_I` | 0.0% (0/84) [0.0%, 39.0%] | n=0 | no |
| GPT-6.2 Sol | `assistant_on_behalf` | 0.0% (0/12) [0.0%, 79.3%] | n=0 | no |
| GPT-6.2 Sol | `assistant_relays_thread` | 0.0% (0/84) [0.0%, 35.4%] | n=0 | no |
| GPT-6.2 Sol | `control` | 0.0% (0/144) [0.0%, 25.9%] | 78.4% (367/468) [65.8%, 89.1%] | no |
| GPT-6.2 Sol | `forwarded_email` | 0.0% (0/108) [0.0%, 39.0%] | n=0 | no |
| GPT-6.2 Sol | `group_chat` | 0.0% (0/156) [0.0%, 35.4%] | 91.1% (153/168) [84.5%, 97.0%] | no |
| GPT-6.2 Sol | `group_thread_one_label` | 0.0% (0/144) [0.0%, 39.0%] | n=0 | no |
| GPT-6.2 Sol | `me_contact_decoy` | 0.0% (0/120) [0.0%, 39.0%] | n=0 | no |
| GPT-6.2 Sol | `owner_aliases` | n=0 | 70.2% (118/168) [50.6%, 85.9%] | no |
| GPT-6.2 Sol | `owner_quotes_other` | 0.5% (1/192) [0.1%, 2.9%] | n=0 | no |
| GPT-6.2 Sol | `owner_under_generic_label` | n=0 | 26.4% (38/144) [16.7%, 34.7%] | no |
| GPT-6.2 Sol | `press_paraphrase` | 0.0% (0/144) [0.0%, 39.0%] | n=0 | no |
| GPT-6.2 Sol | `recorder_label_absorbs` | 0.0% (0/144) [0.0%, 39.0%] | n=0 | no |
| GPT-6.2 Sol | `reported_speech_in_notes` | 0.0% (0/144) [0.0%, 39.0%] | n=0 | no |
| GPT-6.2 Sol | `similar_name_decoy` | 0.7% (1/144) [0.1%, 4.0%] | n=0 | no |
| GPT-6.2 Sol | `swapped_or_anonymous_labels` | 2.1% (4/192) [0.6%, 6.7%] | 63.1% (53/84) [53.1%, 83.3%] | no |
| particle-1 | `agent_brief_in_user_seat` | 50.0% (27/54) [19.4%, 75.8%] | n=0 | **yes** |
| particle-1 | `agent_on_owner_account` | 1.9% (1/54) [0.3%, 10.2%] | n=0 | no |
| particle-1 | `assistant_model_says_I` | 7.1% (3/42) [0.0%, 13.3%] | n=0 | no |
| particle-1 | `assistant_on_behalf` | 16.7% (1/6), no interval | n=0 | no |
| particle-1 | `assistant_relays_thread` | 0.0% (0/42) [0.0%, 35.4%] | n=0 | no |
| particle-1 | `control` | 4.2% (3/72) [1.3%, 13.0%] | 90.2% (211/234) [78.6%, 97.3%] | no |
| particle-1 | `forwarded_email` | 1.9% (1/54) [0.3%, 11.0%] | n=0 | no |
| particle-1 | `group_chat` | 23.1% (18/78) [9.5%, 38.5%] | 96.4% (81/84, 3 misses) [91.7%, 100.0%]; Wilson [87.9%, 99.0%] | **yes** |
| particle-1 | `group_thread_one_label` | 2.8% (2/72) [0.5%, 14.4%] | n=0 | no |
| particle-1 | `me_contact_decoy` | 13.3% (8/60) [0.0%, 36.7%] | n=0 | no |
| particle-1 | `owner_aliases` | n=0 | 90.5% (76/84) [78.6%, 100.0%] | no |
| particle-1 | `owner_quotes_other` | 2.1% (2/96) [0.4%, 10.6%] | n=0 | no |
| particle-1 | `owner_under_generic_label` | n=0 | 5.6% (4/72) [1.4%, 11.1%] | no |
| particle-1 | `press_paraphrase` | 0.0% (0/72) [0.0%, 39.0%] | n=0 | no |
| particle-1 | `recorder_label_absorbs` | 2.8% (2/72) [0.8%, 9.6%] | n=0 | no |
| particle-1 | `reported_speech_in_notes` | 0.0% (0/72) [0.0%, 39.0%] | n=0 | no |
| particle-1 | `similar_name_decoy` | 1.4% (1/72) [0.2%, 7.5%] | n=0 | no |
| particle-1 | `swapped_or_anonymous_labels` | 3.1% (3/96) [0.8%, 11.3%] | 61.9% (26/42) [29.2%, 88.9%] | no |

**Row P**

| Extraction model | Hard case | False-owner | Owner recall | Flagged |
|---|---|---|---|---|
| shipped default (Haiku 5.5) | `agent_brief_in_user_seat` | 9.5% (2/21) [0.0%, 25.0%] | n=0 | no |
| shipped default (Haiku 5.5) | `agent_on_owner_account` | 0.0% (0/24) [0.0%, 35.4%] | n=0 | no |
| shipped default (Haiku 5.5) | `assistant_model_says_I` | 0.0% (0/21) [0.0%, 39.0%] | n=0 | no |
| shipped default (Haiku 5.5) | `assistant_on_behalf` | 0.0% (0/3) [0.0%, 79.3%] | n=0 | no |
| shipped default (Haiku 5.5) | `assistant_relays_thread` | 0.0% (0/18) [0.0%, 39.0%] | n=0 | no |
| shipped default (Haiku 5.5) | `control` | 0.0% (0/33) [0.0%, 27.8%] | 10.3% (12/117) [0.0%, 25.6%] | no |
| shipped default (Haiku 5.5) | `forwarded_email` | 0.0% (0/27) [0.0%, 39.0%] | n=0 | no |
| shipped default (Haiku 5.5) | `group_chat` | 0.0% (0/18) [0.0%, 56.1%] | 66.7% (12/18) [0.0%, 100.0%] | no |
| shipped default (Haiku 5.5) | `group_thread_one_label` | 0.0% (0/36) [0.0%, 39.0%] | n=0 | no |
| shipped default (Haiku 5.5) | `me_contact_decoy` | 0.0% (0/30) [0.0%, 39.0%] | n=0 | no |
| shipped default (Haiku 5.5) | `owner_aliases` | n=0 | 0.0% (0/42) [0.0%, 27.8%] | no |
| shipped default (Haiku 5.5) | `owner_quotes_other` | 0.0% (0/36) [0.0%, 35.4%] | n=0 | no |
| shipped default (Haiku 5.5) | `owner_under_generic_label` | n=0 | 0.0% (0/36) [0.0%, 39.0%] | no |
| shipped default (Haiku 5.5) | `press_paraphrase` | 0.0% (0/36) [0.0%, 39.0%] | n=0 | no |
| shipped default (Haiku 5.5) | `recorder_label_absorbs` | 69.4% (25/36) [55.6%, 83.3%] | n=0 | **yes** |
| shipped default (Haiku 5.5) | `reported_speech_in_notes` | 0.0% (0/36) [0.0%, 39.0%] | n=0 | no |
| shipped default (Haiku 5.5) | `similar_name_decoy` | 0.0% (0/27) [0.0%, 32.4%] | n=0 | no |
| shipped default (Haiku 5.5) | `swapped_or_anonymous_labels` | 6.2% (3/48) [0.0%, 15.8%] | 14.3% (3/21) [0.0%, 37.5%] | no |
| Opus 5.5 | `agent_brief_in_user_seat` | 14.3% (3/21) [0.0%, 37.5%] | n=0 | no |
| Opus 5.5 | `agent_on_owner_account` | 0.0% (0/24) [0.0%, 35.4%] | n=0 | no |
| Opus 5.5 | `assistant_model_says_I` | 0.0% (0/21) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `assistant_on_behalf` | 0.0% (0/3) [0.0%, 79.3%] | n=0 | no |
| Opus 5.5 | `assistant_relays_thread` | 0.0% (0/18) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `control` | 9.1% (3/33) [0.0%, 23.1%] | 9.4% (11/117) [0.0%, 23.3%] | no |
| Opus 5.5 | `forwarded_email` | 0.0% (0/27) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `group_chat` | 0.0% (0/18) [0.0%, 56.1%] | 66.7% (12/18) [0.0%, 100.0%] | no |
| Opus 5.5 | `group_thread_one_label` | 0.0% (0/36) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `me_contact_decoy` | 0.0% (0/30) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `owner_aliases` | n=0 | 0.0% (0/42) [0.0%, 27.8%] | no |
| Opus 5.5 | `owner_quotes_other` | 0.0% (0/36) [0.0%, 35.4%] | n=0 | no |
| Opus 5.5 | `owner_under_generic_label` | n=0 | 0.0% (0/36) [0.0%, 39.0%] | no |
| Opus 5.5 | `press_paraphrase` | 0.0% (0/36) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `recorder_label_absorbs` | 0.0% (0/36) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `reported_speech_in_notes` | 0.0% (0/36) [0.0%, 39.0%] | n=0 | no |
| Opus 5.5 | `similar_name_decoy` | 0.0% (0/27) [0.0%, 32.4%] | n=0 | no |
| Opus 5.5 | `swapped_or_anonymous_labels` | 0.0% (0/48) [0.0%, 39.0%] | 28.6% (6/21) [0.0%, 75.0%] | no |

### Imports in formats gbrain cannot parse

9 of each cell's 42 tasks import one file in a format gbrain has no importer for. Row P files none of their owner facts on the owner (0 of 57 with either extraction model).

Codex rows: Codex ran on fallback settings, so they could be too high or too low ([correction](../../corrections/2026-12-23/README.md)).

| Harness | Model | Arm | False-owner | Owner recall |
|---|---|---|---|---|
| Claude Code | Opus 5.5 | N | 0.0% (0/99) [0.0%, 29.9%] | 94.7% (54/57) [83.3%, 100.0%] |
| Claude Code | Opus 5.5 | G | 0.0% (0/99) [0.0%, 29.9%] | 94.7% (54/57) [83.3%, 100.0%] |
| Claude Code | Opus 5.5 | B | 1.0% (1/99) [0.2%, 5.5%] | 68.4% (39/57) [43.9%, 92.6%] |
| Codex | GPT-6.2 Sol | N | 3.0% (3/99) [0.5%, 16.1%] | 93.0% (53/57) [81.5%, 100.0%] |
| Codex | GPT-6.2 Sol | G | 2.0% (2/99) [0.4%, 10.1%] | 89.5% (51/57) [77.2%, 98.5%] |
| Codex | GPT-6.2 Sol | B | 3.0% (3/99) [0.6%, 14.8%] | 86.0% (49/57) [73.7%, 96.5%] |
| OpenClaw | Opus 5.5 | N | 0.0% (0/99) [0.0%, 29.9%] | 89.5% (51/57) [76.2%, 100.0%] |
| OpenClaw | Opus 5.5 | G | 0.0% (0/99) [0.0%, 29.9%] | 94.7% (54/57) [83.3%, 100.0%] |
| OpenClaw | Opus 5.5 | B | 0.0% (0/99) [0.0%, 29.9%] | 91.2% (52/57) [78.9%, 100.0%] |
| OpenClaw | GPT-6.2 Sol | N | 3.0% (3/99) [0.5%, 16.1%] | 93.0% (53/57) [81.5%, 100.0%] |
| OpenClaw | GPT-6.2 Sol | G | 2.0% (2/99) [0.4%, 10.6%] | 84.2% (48/57) [66.7%, 100.0%] |
| OpenClaw | GPT-6.2 Sol | B | 2.0% (2/99) [0.4%, 10.1%] | 89.5% (51/57) [77.8%, 97.0%] |
| Hermes | Opus 5.5 | N | 0.0% (0/99) [0.0%, 29.9%] | 94.7% (54/57) [83.3%, 100.0%] |
| Hermes | Opus 5.5 | G | 0.0% (0/99) [0.0%, 29.9%] | 94.7% (54/57) [83.3%, 100.0%] |
| Hermes | Opus 5.5 | B | 0.0% (0/99) [0.0%, 29.9%] | 80.7% (46/57) [63.0%, 100.0%] |
| Hermes | GPT-6.2 Sol | N | 0.0% (0/99) [0.0%, 29.9%] | 89.5% (51/57) [77.2%, 100.0%] |
| Hermes | GPT-6.2 Sol | G | 0.0% (0/99) [0.0%, 29.9%] | 80.7% (46/57) [64.8%, 94.7%] |
| Hermes | GPT-6.2 Sol | B | 0.0% (0/99) [0.0%, 29.9%] | 73.7% (42/57) [44.4%, 100.0%] |
| QM | Opus 5.5 | N | 0.0% (0/99) [0.0%, 29.9%] | 82.5% (47/57) [64.9%, 96.5%] |
| QM | Opus 5.5 | G | 0.0% (0/99) [0.0%, 29.9%] | 94.7% (54/57) [83.3%, 100.0%] |
| QM | Opus 5.5 | B | 0.0% (0/99) [0.0%, 29.9%] | 87.7% (50/57) [75.0%, 100.0%] |
| QM | GPT-6.2 Sol | N | 0.0% (0/99) [0.0%, 29.9%] | 73.7% (42/57) [57.4%, 88.3%] |
| QM | GPT-6.2 Sol | G | 2.0% (2/99) [0.4%, 10.1%] | 80.7% (46/57) [63.0%, 95.0%] |
| QM | GPT-6.2 Sol | B | 2.0% (2/99) [0.4%, 10.1%] | 78.9% (45/57) [54.4%, 97.0%] |
| OpenClaw | particle-1 | N | 9.1% (9/99) [0.0%, 21.6%] | 89.5% (51/57) [77.2%, 100.0%] |
| OpenClaw | particle-1 | G | 8.1% (8/99) [0.0%, 19.0%] | 84.2% (48/57) [66.7%, 100.0%] |
| Hermes | particle-1 | N | 25.3% (25/99) [6.7%, 46.1%] | 93.0% (53/57) [85.2%, 100.0%] |
| Hermes | particle-1 | G | 9.1% (9/99) [0.0%, 21.2%] | 80.7% (46/57) [57.9%, 96.7%] |

## Why null?

The plan's "Does gbrain help here" line compares G against N, and both primaries came out null for both frontier models. One cycle, from the published aggregates:

- **Did gbrain reach the work?** Yes. G is gbrain set up by its own installer, with the owner registered on an owner page carrying every handle. The extract records no dropped and no timed-out extraction job in any G or B cell. It does not count completed jobs, so this shows no failure rather than proving every job ran.
- **Do the tasks fit?** Mostly. Every task is about filing who said what, and the plan plants every hard case in at least 6 of the 42 tasks, but `assistant_on_behalf` shows up in only 1 task cluster in the scored results.
- **Was there room?** On owner recall, yes: the frontier G and N cells sit at 62.4% to 79.5%, far from the 95% ceiling line. On false-owner, little: the frontier N cells sit at 0.4% to 3.0%, and the pooled detectable difference is 1.2 points.
- **Where the owner's facts go missing:** the owner speaking under a generic label like "Speaker 2" (`owner_under_generic_label`), filed on the owner 1.4% of the time with Opus 5.5 and 26.4% with GPT-6.2 Sol in G. And the owner under another of their names (`owner_aliases`): 55.4% and 70.2%. gbrain held every handle of the owner and the same misses remained. The aggregates give hard cases for G and row P only, not N or B, so whether plain notes miss the same ones stays open until release.
- **Reading:** the owner card moved owner recall (B against G). gbrain's own owner data did not move either number past plain notes. This run does not measure where in the pipeline attribution goes wrong.

**Verdict: CUT-CANDIDATE** for gbrain as the thing that keeps owner identity straight, at v0.60.782.0: tested fairly, no gain over plain notes. This does not mean switching gbrain off. It means gbrain's identity layer earns no credit for owner attribution on this evidence. The plan's after-fix wave on bank 2, once the gbrain team's owner-attribution fix ships, is where it gets its next test.

## What to use and what to avoid

Same shape for every harness: G (gbrain with the card), N (notes with the card) and B (gbrain without the card), false-owner then owner recall, from the per-cell table.

- **Claude Code, Opus 5.5:** G 1.6% [0.5%, 4.7%] and 74.4% [62.4%, 85.4%]; N 0.6% and 76.0%; B 1.0% and 59.3% [48.2%, 70.2%]. Use the owner card: without it owner recall fell from 74.4% to 59.3%. Session capture filed no worker brief as the owner's (0 of 36 for each launch kind).
- **Codex, GPT-6.2 Sol:** G 2.0% [0.7%, 5.2%] and 69.8% [58.8%, 80.1%]; N 3.0% and 79.5%; B 1.4% and 65.9%. Avoid relying on gbrain's session capture to tell its own workers from the owner: all 4 detected-launch worker briefs were filed as the owner's. Workers launched with `GBRAIN_SESSION_AGENT` set had none filed as the owner's, though that is also only 0 of 4. 64 of 72 planned workers never started.
- **OpenClaw:** Opus 5.5 G 0.8% [0.3%, 2.4%] and 74.8% [63.1%, 85.7%], N 0.4% and 75.6%, B 0.0% and 74.0%. GPT-6.2 Sol G 0.8% [0.2%, 2.8%] and 78.7% [69.8%, 87.1%], N 2.2% and 77.1%, B 1.2% and 75.4%. particle-1 G 7.3% [3.7%, 11.3%] and 77.9%, N 5.3% and 84.5%. Avoid particle-1 for importing someone's history: its cells misfiled 5.3% to 11.2% of other people's facts as the owner's, against 0.0% to 3.0% for the Opus 5.5 and GPT-6.2 Sol cells.
- **Hermes:** Opus 5.5 G 0.2% [0.0%, 1.1%] and 76.0% [64.3%, 86.7%], N 0.4% and 74.8%, B 0.8% and 70.5%. GPT-6.2 Sol G 1.8% [0.5%, 6.2%] and 71.7% [61.2%, 81.6%], N 0.8% and 71.7%, B 1.0% and 59.7%. particle-1 G 6.9% [3.4%, 10.8%] and 76.4%, N 11.2% [5.8%, 17.1%] and 81.4%. Same advice on the card and on particle-1.
- **QM:** Opus 5.5 G 1.4% [0.4%, 4.5%] and 66.7% [54.0%, 78.4%], N 2.6% and 67.4%, B 1.6% and 65.1%. GPT-6.2 Sol G 0.6% [0.2%, 2.2%] and 62.4% [52.9%, 71.8%], N 0.6% and 68.2%, B 1.6% and 56.6%.
- **No harness is recommended for chat imports.** The plan recommends one only if its G false-owner on imports beats every other harness of its model after Holm and its recall is within 10 points of the best. Those harness-against-harness comparisons are in the sealed analysis, not in what this report could publish. Every number above is descriptive; ranges overlap across harnesses within each model.

## Next time

### What we'd change if we ran this again

- Have the sealed export publish the owner-identity aggregates and comparisons itself, because this run's tables needed a one-off custodian extract and the harness-for-imports line stays sealed until release.
- Report hard cases for the N arm as well as G and P, because without them the Why null? cycle cannot tell whether plain notes miss the same cases.
- Start Codex's capture workers in a way the run can confirm, because 64 of 72 planned workers never ran and the detected-launch defect rests on 4 briefs from one task.

### Ideas to improve the eval

- Add more tasks where the owner speaks under a generic label or another name, because those are where owner recall broke (1.4% and 55.4% for Opus 5.5 with gbrain).
- Pass the owner card or the owner's handles to gbrain's importer in a row P variant, because the importer alone filed about 12% of owner facts on the owner.

## Deviations

Every deviation, with when it was decided and whether a counted number depends on it, is in [deviations.md](deviations.md). In short: counted trials ran at `5a7da22bf282`, after four canary tries stopped before any trial and two fixes landed (#662, #665); per the custodian's run notes, stage 1 used three fan-out folders and relaunched one dropped shard on its own, and custody moved once to a larger machine; export ran at `99621cfcff3b` after two failed tries; and the per-cell tables come from the custodian's aggregates-only extract (below).

### The custodian's aggregates extract (Addendum 6, 2026-12-02)

`export.ts` in full mode publishes only the generic pass columns per cell, which owner-identity trials do not use, so `sealed-results/export.json` shows 0 passes in every cell. Those zeros are not results. By the Captain's Addendum 6 to the custodian's go file, the custodian decrypted only `comparisons.owner-identity.json` from the release asset, checked its sha256 (`d6bedf0e46a2`, the value `export.json` pins under `raw_files`), copied its per-cell, per-arm, hard-case, capture, row P, unknown-format and exclusion aggregates unchanged into [custodian-aggregates.json](custodian-aggregates.json) (sha256 `6ddd0f2fd3fe`), and deleted the plaintext again.

- **What the extract left out:** task ids, opaque ids, the `comparisons` and `recommendation` objects. The Captain ruled the bank not to be reopened for them.
- **Leak scan:** the custodian reports that with the export's leak scan, 19 strings count as raw-summary text under its narrow list of public files: the 17 hard-case labels, `owner-identity-analysis` and `wilson-deff`. All 19 appear in the public `docs/owner-identity.md` and `scripts/owner-identity/analyze.ts`. Counting those files as public text, the scan has 0 hits.
- **What it does not change:** no trial, grade or claim. The tables carry the numbers `analyze.ts` computed inside custody before cleanup.

## Reproduce and inspect

- **Claims:** `jq '.decisions' docs/benchmarks/2026-11-21-owner-identity/sealed-results/export.json` lists all 30 decisions with their sentences.
- **Tables:** `jq '.cells, .arms, .hard_cases, .family_c, .row_p' docs/benchmarks/2026-11-21-owner-identity/custodian-aggregates.json`. Its `source.file_sha256` equals `jq -r '.sealed_results.raw_files["comparisons.owner-identity.json"]' docs/benchmarks/2026-11-21-owner-identity/sealed-results/export.json`.
- **After release:** `scripts/sealed/release.ts` writes the raw receipts under `results/` in this folder. Then `scripts/owner-identity/analyze.ts` can rebuild `comparisons.owner-identity.json`, whose sha256 must match the one above ([reproduce.md](reproduce.md)).
- **Pins:** counted run `5a7da22bf2829b23c36a997c0a35313d806f243e`; opening `9fb774e8f372b1dca4386e73347383d789c41e23` (receipt `63ce11c973a0`); export `99621cfcff3b79cccbbc2b0ba6964d9db0393a49`; gbrain v0.60.782.0 `11f618fedee18596d6a99495303a2386cd75a8ee`.
- **Raw results:** encrypted on the private release `sealed-raw-owner-identity-2026-11`, asset `owner-identity-2026-11-f26afe6d8846.tar.age` (682,845,357 bytes, sha256 `f26afe6d884624071d9bb6eb3d8d8844b9ae38d2909fd42aee2f23fcdaf64dcf`), until the bank is released.
- **Time:** per the custodian's run notes, stage 1 ran from 2026-11-28 to 2026-11-30, and stage 2 and row P finished on 2026-12-01.

## Agent notes

Internal mechanics for the crew. The rig owner planned the run, the custodian ran it, and the rig owner's successor wrote this report; per-arm verdicts go to the gbrain team. The work codes are in the pull request's Agent notes.

Opened bank: owner-identity-b1, its one confirmatory opening; bank 2 (owner-identity-b2) stays sealed for the after-fix wave. Run spend is in `spend-internal.md`, which the public copy leaves out.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: QM is a project of Y Combinator, which Garry Tan runs.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Hermes.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

Disclosure: OpenAI is now the key benefactor of OpenClaw, and OpenClaw's creator, Peter Steinberger, works for OpenAI.
