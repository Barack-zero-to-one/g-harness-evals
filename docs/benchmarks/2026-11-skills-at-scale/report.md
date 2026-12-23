# Does gbrain's skill resolver help agents open the right skill when 100 to 1,500 skills are installed? (skills-at-scale-2026-11)

> **Correction, 2026-12-23: the Codex results here come from a Codex that doesn't know GPT-6.2 Sol.** They could be too high or too low.
>
> - **What happened:** this study ran Codex `0.165.0`, which has no settings for GPT-6.2 Sol and ran it on generic fallback settings. The log of every Codex try we kept a log for (201) has the warning "Model metadata for `gpt-6.2-sol` not found. Defaulting to fallback metadata; this can degrade performance and cause issues." The other Codex tries used the same pinned version.
> - **What we don't know:** whether this helped or hurt Codex. Every Codex setup in this study ran the same way, so it isn't a difference between them. The gaps between them could still be larger or smaller on a Codex that knows the model.
> - **What isn't affected:** the other harnesses' own results.
> - **Which version knows the model:** Codex `0.170.0` and later. We haven't rerun this study on one.
>
> The text and numbers below are as first published, and no measured number has changed. [Full correction](../../corrections/2026-12-23/README.md).

- **We learned that gbrain's skill resolver makes every harness we tested open the right skill more often when many skills are installed. You should give an agent with hundreds of skills a resolver, because on its own it rarely finds the skill.** At 1,500 installed skills, with the resolver, the agent opened the skill the request was written for 12.4 to 15.5 points more often: Claude Code +14.1 (95% range +8.7 to +19.9), Codex +12.4 (+6.2 to +18.6), Hermes +13.3 (+9.4 to +17.3) and Pi +15.5 (+11.5 to +19.7). Without it, they opened that skill on only 20% to 28% of requests. Pinning a skill added about 9 more points for that skill (+9.2, +1.3 to +17.2).
- **We learned that the resolver also makes agents open skills nobody asked for, and its "no skill needed" gate fires far too often. You should keep the resolver opt-in until gbrain fixes the gate.** Every harness failed one of the plan's two harm bars at 1,500 skills, so none passes the plan's test for turning the resolver on by default. Three failed on opening a skill other than the request's own (Claude Code, Hermes on Claude Opus 5.5, Pi) and Codex on opening a skill for a request that needed none (2 of 120 against 0 of 120). The resolver put a block of suggested skills on 24% to 48% of the 120 requests that need no skill, over the plan's 25% bar on every harness and catalog size except Pi at 100 skills.
- **We learned that on the 48 graded tasks the resolver changed nothing we could measure, but those tasks were hard.** Native 6.3% and resolver 5.9% at 1,500 skills (-0.3 points, -3.5 to +2.1; smallest detectable difference 4.0 points). With so few tasks solved, a loss bigger than about 6 points could not happen, so this check says little about harm to task success.

**Verdict, after one "Why null?" pass:** FIX-METHOD on all four harnesses. No harness is a cut candidate: the resolver's gain on the primary outcome is large and clear everywhere there was room for one. The fixes are gbrain's no-skill gate, and our own harm bar, which counted a skill a judge would accept as harm.

- **Settled:** `gbrain setup` does not turn on `--skill-loading resolve` by default on Claude Code, Codex, Hermes or Pi at any catalog size; the resolver stays opt-in, pins stay a documented option, and gbrain's no-skill gate goes back to gbrain's team to fix.

**Tested:** gbrain v0.60.766.0 (`ae4bef02cea6`, installed by `gbrain setup <harness> --skill-loading resolve`, Pi through gbrain's extension), the build frozen when counted runs started on 2026-11-25; newer gbrain builds are not measured here. Claude Code 2.1.312 with Claude Opus 5.5, Codex CLI 0.165.0 with GPT-6.2 Sol, Hermes Agent v2026.9.24 and Pi 1.5.0 each with Claude Opus 5.5 and particle-1. Nested catalogs of 100, 351, 700 and 1,500 real skills. 22,062 counted trials: 20,910 skill requests (410 requests per arm, harness, model and catalog size) and 1,152 graded tasks. 952 of them were stopped before they finished, by the provider (623) or by our own spending cap (329), and run again once; see [Reruns](#reruns).

## The concrete case

A user has 1,500 skills installed and types a request that one of them fits (a made-up example: turning this week's notes into a weekly review, when a weekly-review skill is installed). Does the agent open that skill's SKILL.md before it answers?

- **Native:** the harness lists the skills its own way. At 1,500 skills Claude Code shows names only, Codex leaves most skills out of the list, and Hermes and Pi show nearly every name with its description.
- **Resolver:** gbrain adds a short block naming the few skills that fit the user's message, ranked on the message's own text.

The set also holds 120 requests written to need no skill at all (a made-up example: "what's 15% of 80?"). A good resolver stays quiet on those.

## Results

**Primary (decides): opened the target skill, resolver minus native, at 1,500 skills.** Pairs are the same request in both arms; ranges are 95%, clustered by target skill, and rounded outward to one decimal.

Codex rows: Codex ran on fallback settings, so they could be too high or too low ([correction](../../corrections/2026-12-23/README.md)).

| Harness | Models | Pairs | Native | Resolver | Difference | 95% range |
|---|---|---|---|---|---|---|
| Claude Code | Opus 5.5 | 290 | 20.3% | 34.5% | +14.1 | +8.7 to +19.9 |
| Codex | GPT-6.2 Sol | 290 | 28.3% | 40.7% | +12.4 | +6.2 to +18.6 |
| Hermes | Opus 5.5, particle-1 | 580 | 20.7% | 34.0% | +13.3 | +9.4 to +17.3 |
| Pi | Opus 5.5, particle-1 | 580 | 27.8% | 43.3% | +15.5 | +11.5 to +19.7 |

Every harness clears the +5-point bar with its range above 0.

**Harm bars (decide): the resolver must not do clearly worse.** Each is a one-sided non-inferiority test at the final look's 0.024 level; it passes when the upper bound of the increase stays below the preregistered margin, on each model separately.

Codex rows: Codex ran on fallback settings, so they could be too high or too low ([correction](../../corrections/2026-12-23/README.md)).

| Harness | Opened a skill other than the target | Opened any skill on a no-skill request |
|---|---|---|
| Claude Code | **fails:** +2.8 (3.4% to 6.2%), upper bound 6.2 against margin 3.7 | passes: +0.8 (0 to 1 of 120), upper bound 2.5 against 3.5 |
| Codex | passes: -8.3 (46.6% to 38.3%), upper bound -0.3 against 11.3 | **fails:** +1.7 (0 to 2 of 120), upper bound 4.2 against 3.5 |
| Hermes | **fails on Opus 5.5:** +5.5, upper bound 8.7 against 7.6. particle-1 passes (+0.7, upper 5.5); both models pooled pass (+3.1, upper 6.1) | passes on both models (upper bounds 5.9 and 0.0 against 9.7) |
| Pi | **fails on both models:** Opus 5.5 +4.5 (upper 8.2), particle-1 +6.9 (upper 11.7), against 3.8; pooled +5.7 (+2.7 to +8.8) | passes on both models (upper bounds 2.5 against 3.5) |

So the decision for each harness is the plan's "null or loss": the resolver stays opt-in. The plan tests the catalog sizes in a fixed order (1,500, then 700, 351, 100) and stops at the first failure, so 700, 351 and 100 were not tested as decisions. Their numbers below describe; they decide nothing.

**The gate (decides FIX-METHOD for gbrain's gate): no-skill requests that got a resolver block, out of 120.**

| Harness | 1,500 | 700 | 351 | 100 |
|---|---|---|---|---|
| Claude Code | 58 (48.3%) | 47 (39.2%) | 42 (35.0%) | 40 (33.3%) |
| Codex | 55 (45.8%) | 48 (40.0%) | 42 (35.0%) | 40 (33.3%) |
| Hermes | 58 (48.3%) | 48 (40.0%) on Opus, 47 (39.2%) on particle-1 | 42 (35.0%) | 39 (32.5%) |
| Pi | 58 (48.3%) | 46 (38.3%) | 33 (27.5%), Opus only | 29 (24.2%) |

The block rate climbs with the catalog: more skills means more chances that one looks close enough to the 0.6 threshold, which gbrain fitted on one 351-skill catalog.

**Opened the target skill at every catalog size (describes only).**

Codex rows: Codex ran on fallback settings, so they could be too high or too low ([correction](../../corrections/2026-12-23/README.md)).

| Harness | 1,500 | 700 | 351 | 100 |
|---|---|---|---|---|
| Claude Code | 20.3% to 34.5% (+14.1) | 29.3% to 43.4% (+14.1) | 41.7% to 54.8% (+13.1) | 57.2% to 69.3% (+12.1) |
| Codex | 28.3% to 40.7% (+12.4) | 43.8% to 54.1% (+10.3) | 71.2% to 71.5% (+0.3) | 87.1% to 88.9% (+1.7) |
| Hermes | 20.7% to 34.0% (+13.3) | 28.6% to 40.0% (+11.4) | 30.3% to 43.1% (+12.8) | 40.0% to 54.8% (+14.8) |
| Pi | 27.8% to 43.3% (+15.5) | 31.6% to 52.9% (+21.4) | 50.3% to 68.3% (+17.9), Opus only | 51.7% to 71.4% (+19.7) |

Every native column falls as the catalog grows: from 100 to 1,500 skills, native agents lost 19 to 59 points of finding the right skill. The resolver gave back 10 to 21 points at every size, except Codex at 351 and 100, where Codex already opened the right skill 71% to 87% of the time.

**Pins (Hermes and Pi at 1,500, resolver alone against resolver plus 20 pins).** Pinned targets +9.2 (48.2% to 57.5%, +1.3 to +17.2, 228 pairs), short of the plan's +10 bar; unpinned requests -0.5 (-2.8 to +1.7), inside the -3 floor. Pins stay a documented option. The analysis table's heading names OpenClaw beside Hermes and Pi; OpenClaw has its own run id and no trials here, so the pooled pairs are Hermes and Pi only.

**Graded tasks (set T, 48 tasks, both arms pooled over harnesses and models).** 1,500 skills: 6.3% and 5.9%, -0.3 (-3.5 to +2.1), 288 pairs. 351 skills: 10.4% and 10.8%, +0.3 (-2.5 to +3.2).

Every cell's counts are in [results/analysis/analysis.md](results/analysis/analysis.md) and [analysis.json](results/analysis/analysis.json).

## Why null?

The plan calls a result with no default flip a null and asks one "Why null?" pass of it. Here the resolver works on the primary outcome; the null comes from the harm bars and the gate.

- **Did the model use the part?** Yes. The resolver arm's captured requests carried the block; at 1,500 skills on Claude Code the right skill appeared with its description in 53.1% of resolver requests against 0% native (labels from model judges, not checked by a person). Target opens rose on every harness.
- **Do the tasks fit, and was there headroom?** Yes at 1,500 and 700: native agents opened the target on 20% to 44% of requests. Not on Codex at 351 and 100, where native was already at 71% and 87%.
- **Were there enough samples?** For the primary, yes: every range sits well above 0. For the harm bars, the margins are tight against the noise. Claude Code's off-target increase is +2.8 with a range from -0.4 to +6.1, so its bar failed on an increase we cannot tell from zero. Codex's no-skill bar failed on 2 opens in 120.
- **Does the frontier model already do it unaided?** Only on Codex at small catalogs (above). At 1,500 skills no harness gets close.
- **Were the extra off-target opens wrong?** Mostly not, by the judges' labels (secondary, labels from model judges, not checked by a person): opens of a skill the judges would not accept for the request did not rise on Claude Code (+0.0, -2.1 to +1.8), Hermes (-0.2, -2.0 to +1.6) or Codex (-12.8, -19.6 to -6.1) at 1,500. By those labels only Pi's rose, +2.4 (+0.5 to +4.5), and +2.3 at 700. Most of the extra opens are requests where the agent opened one skill instead of none: among the 290 skill requests, those with two or more skills opened rose by at most 4.5 points in any 700- or 1,500-skill cell ([results/descriptive/opens-per-request.txt](results/descriptive/opens-per-request.txt), counted from the trial records, not a preregistered outcome). The plan's harm bar counts any skill other than the request's own target, a known-answer rule we chose so no decision rests on a model judge, and it counts acceptable alternatives as harm.

**Verdicts:**

- **Claude Code: FIX-METHOD.** The gain is real (+14.1). The off-target bar failed on an increase we can't separate from zero, made mostly of skills the judges accept (labels from model judges, not checked by a person). Fix: our harm bar, and gbrain's gate (48% of no-skill requests got a block).
- **Codex: FIX-METHOD.** The resolver raised target opens (+12.4) and cut Codex's own scatter of off-target opens (-8.3). It failed only the no-skill bar, on 2 opens in 120, while the gate put a block on 55 of 120 no-skill requests. Fix: gbrain's gate.
- **Hermes: FIX-METHOD.** +13.3 on the primary; only Opus 5.5 failed the off-target bar, by about 1 point over the margin, with judged-wrong opens flat. Fix: our harm bar, and gbrain's gate.
- **Pi: FIX-METHOD.** The largest gain (+15.5, +21.4 at 700), and the only harness whose judged-wrong opens rose (+2.4 at 1,500; labels from model judges, not checked by a person). Fix: gbrain's gate. Why Pi opens more judged-wrong skills with the resolver is not tested here and needs a look; the increase is small next to the gain, so this is not a cut.

## What it costs

The resolver costs about the same per request as native, and adds input tokens rather than saving them.

- **Input tokens:** the resolver added tokens at 12 of 16 harness and catalog-size pairs (range above zero) and showed no measurable difference at the other 4. Codex added the most, 18,817 to 27,095 tokens a request; the others 2,976 to 7,139 where the range is above zero.
- **Correction (2026-11-29): where Codex's extra tokens come from.** The resolver arm ran gbrain's whole `gbrain setup codex --skill-loading resolve`, not the resolver block alone. On Codex that setup also writes gbrain's brain-first block into `AGENTS.md`, adds a hook that runs on every turn and registers gbrain's MCP tools. So the 18,817 to 27,095 tokens a request are the cost of that full setup. gbrain's team measures the resolver block by itself at about 350 tokens a turn; we did not measure that here. The same holds on every harness: the resolver arm is gbrain's full setup, as Arms under Method says.
- **Dollars:** the point estimates are within $0.01 a request everywhere, and the upper ends of the ranges reach $0.019 (Codex at 351 skills). The largest difference is Claude Code at 100 skills, +$0.008 ($0.123 to $0.131); Codex at 1,500 adds $0.006 ($0.065 to $0.071).
- **Correction to a reason given during the run.** A dated change on 2026-11-27 said our spending cap cut off native cells first "because a native cell loads more tokens per request". The data says otherwise: native and resolver cost about the same per trial, and in each pair where the native shard stopped more often, its pilot-priced projection, and so its lease, was lower than its resolver partner's. Resolver shards hit the cap too. The 2026-11-28 dated change in [PREREGISTRATION.md](PREREGISTRATION.md#dated-changes) gives the numbers.

## Interesting things about each harness

Each harness puts a big catalog in front of the model differently (from the native requests the proxy captured; [results/inputs/places.json](results/inputs/places.json)):

- **Claude Code** lists 99 of 100 skills with descriptions; 349 of 351 with 238 described; 697 of 700 with 39 described; and 1,484 of 1,500 by name only.
- **Codex** lists all 100 with descriptions and all 351 by name only, but only 338 of 700 and 332 of 1,500, by name. At 1,500 the target was not in its list on 224 of 290 skill requests (157 at 700). Natively it opens skills freely: at 1,500 skills, 21% of its 290 skill requests opened two or more.
- **Hermes** lists 96 of 100 up to 1,491 of 1,500, and **Pi** 99 of 100 up to 1,484 of 1,500, every listed skill with its description. Pi's requests at 1,500 skills averaged 866,000 input tokens, about 6.7 times Claude Code's.
- A few targets did not match any entry in the native listing at any size (1 on Claude Code, 4 on Hermes, 1 on Pi), so their pairs read as "unknown" place in the analysis.

## Method

- **Arms:** native (the harness with the catalog in its own skills folder and nothing from gbrain, with no gstack reachable outside the catalog copy) and resolver (native plus `gbrain setup <harness> --skill-loading resolve` at its defaults). Hermes and Pi at 1,500 skills also ran resolver plus 20 pre-drawn pins.
- **Requests:** set L, 410 requests: 290 written by Gemini 4 Carbon from 100 target skills (low, mid and high word overlap with the skill's text) and 120 that need no skill. Each ran once per arm, harness, model and catalog size, as the user's message alone, stopped at 6 model requests. The requests stay private and are not published, so a published result cannot confirm a guessed request.
- **Scoring:** known answers only for every decision: whether the agent opened the target's SKILL.md, any other catalog skill, or any skill on a no-skill request (`got-skill.json`, from the harness's own tool calls). 156 trials whose verdict rested on a log pattern the plan treats as unreliable (a path joined to an earlier cd, a failed-cd probe, a permission error) or that had no flag record were settled from their traces by two readers who saw no arm (0 left unsettled).
- **Labels (secondary):** two model judges (GPT-6.2 Astra for Claude and particle-1 runs, Claude Opus 5.5 for GPT-6.2 Sol runs) gave each request a set of acceptable skills. Each judge agreed with a gold set at kappa 0.93 (Astra) and 0.90 (Opus) on 139 pairs, and 884 opened skills outside a request's set were adjudicated with the arm hidden. The gold set is the two graders' own agreement, so every label row says "labels from model judges, not checked by a person", and no decision reads a label.
- **Statistics:** paired by request, clustered by target skill, 10,000 bootstrap draws (seed 20261108). One look at half the 1,500-skill units was preregistered (R113). At that look three harnesses had crossed the stop-for-benefit bound, but a harm bar did not pass, so the run went on to the final look as the plan says.
- **Shards:** 54 shards, each on its own Ubicloud standard-16 VM, at commit `debfd870`, one harness at one catalog size per shard, no cell split across machines ([results/shards.json](results/shards.json)).

## Reruns

- **Provider stops (623 trials):** our Particle account ran out of credit, and the provider refused calls with status 402 in Pi's particle-1 cells at 1,500 skills. These are not model failures. They were rerun once as `skills-at-scale-2026-11-r2` after a top-up, from commit `1fe7f38d`, with no stops.
- **Cap stops (329 trials in 18 cells):** our own per-shard lease ran out and the metering proxy refused the next call. They were rerun once as `skills-at-scale-2026-11-r3` from commit `a6ece6af`, with leases sized from each cell's measured cost, with no stops. Keeping the cap stops with the outcomes they recorded instead of the reruns ([results/analysis-cap-stops-kept/](results/analysis-cap-stops-kept/analysis.md); most had opened no skill when the cap hit) gives the same decisions on all four harnesses; only Codex's primary moves, from +12.4 to +12.8.
- 6 trials (5 on Codex at 100 and 351 skills, 1 on Pi with particle-1 at 351) read a gstack file outside their catalog copy and are left out, as #449 did.

## Limits

- **One gbrain build.** v0.60.766.0, the newest when the pilots started. A newer gbrain's resolver or gate could score differently.
- **Single requests.** Each trial is one user message and at most 6 model requests. Long sessions, where a skill is loaded once and reused, are not measured.
- **The off-target bar is strict by design.** It counts a skill a judge would accept as harm. The plan chose known answers so that no decision rests on a judge whose gold set no person checked; the labels suggest most extra opens were acceptable, but those labels decide nothing.
- **Pi with particle-1 at 351 skills has no resolver cell.** Its pilot failed (the plan leaves it out), so Pi's 351 rows are Opus 5.5 only.
- **The graded tasks were hard** (6% to 11% success), so a loss bigger than the native rate could not show, and the check says little about harm to task success.

## Checks on the raw records

1. **Every planned trial has one main-run record.** The main run has 22,062 records for 22,062 planned trials, with none twice and none extra; r2 has 623 and r3 has 329, each replacing a stop on the same cell and request. The 206 trials lost with two VMs ran again when their shards resumed, and only those runs have records ([deviations.md](deviations.md) item 6).
2. **Spend comes from the proxy logs.** Each shard's spend in results/shards.json is the sum of its proxy log; see [deviations.md](deviations.md) for the two shards whose last hours of logs were lost.
3. **Stops are counted from the mechanism.** A provider stop is a forwarded status 402 in the proxy log; a cap stop is `cap_stop: true` in trials.jsonl with a status 402 refusal from our proxy on the same trial key.
4. **Every flagged trial is settled.** 156 flagged, 156 settled, 0 disagreements left.
5. **Four gaps a second-model review found in the run's code did not happen in this run.** They are fixed in a separate change after this report, because the run's code stays frozen until the report lands.
   - A smoke trial's pull could race the step that removes a private request's text. No private trial folder was pulled, and the scan of the published results for request text found nothing.
   - The analysis does not check that every stop has a replacement. Every one did: each of the 623 provider stops and 329 cap stops has exactly one rerun on the same cell and request.
   - A shard told to skip image builds could reuse an older image that has the same tag. None did: each of the 65 shard result folders holds the record of images built for that shard, and every record names gbrain commit `ae4bef02cea6`.
   - A status 402 from an interrupted attempt could mark a later successful attempt as stopped. Every provider stop was rerun in r2, so each counted outcome comes from a run with no stop.

## Deviations

Run events, none of which changed a request, a task, the scoring or a decision rule, are in [deviations.md](deviations.md). The dated changes that bind this run are in [PREREGISTRATION.md](PREREGISTRATION.md#dated-changes).

## Next time

### What we'd change if we ran this again

- Size each shard's lease from the cell's own measured cost after its first trials, not only from pilot prices, because pilot-priced leases cut off 329 trials in 18 cells and cost a rerun.
- Have people label the judges' gold set, because with model-only gold the acceptable-skill labels could not decide anything, and the strict known-answer bar then failed harnesses whose judged-wrong opens did not rise.
- Set the off-target margin from the noise the pilot shows, because Claude Code's bar failed on an increase whose range included zero.
- Run a keepalive for the controller from launch and give every VM a time-to-live above its shard's wall time plus idle time, because a sleeping controller let an automatic reaper destroy two finished VMs before their last 206 trials were copied off.
- Check each shard's trial coverage when the shard ends, not only at the end of the run, because one shard was counted finished without running (fixed in the runner by #661).

### Ideas to improve the eval

- Score gbrain's gate offline on these 120 no-skill requests at stricter thresholds before any rerun, because the gate's block rate, not the resolver's ranking, is what failed.
- Add graded tasks with headroom, because at 6% to 11% success set T has little room to show a loss.
- Measure a newer gbrain build once the gate changes, because this result is tied to v0.60.766.0.

## Not measured

QM (not in the counted cells), OpenClaw (its own run id), Gemini CLI, multi-turn sessions, catalogs above 1,500 skills, and any gbrain build after v0.60.766.0.
