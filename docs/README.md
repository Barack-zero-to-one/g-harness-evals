# docs/

harness-evals v0.0.12. The index of this directory: one line per page, saying what the page answers. The repository's own front page is [../README.md](../README.md); the writing rules every page follows are in [../CLAUDE.md](../CLAUDE.md). Every published number on these pages is tied to a committed record of the tries behind it (a receipt), and [receipts-manifest.json](receipts-manifest.json) is the machine-readable list of those receipts.

## Start here

New to this repository? Read these first:

- [../README.md](../README.md): what we tested and what we found, with links to the harness rankings.
- [all-runs.md](all-runs.md): every public run in one table to download, and what each column means.
- [results-overview.md](results-overview.md): the main results so far, what reversed or stayed undecided, and how to read them.
- [research-journal/README.md](research-journal/README.md): plain-English dated research notes, browse views by date, exact model, harness version, and research question, plus a reconciled inventory of all benchmark folders and findings.
- [rankings.md](rankings.md): the harness rankings, one generated table per task set and model.
- [scoreboard.md](scoreboard.md): the full results tables behind the harness rankings, with every caveat.
- [../findings/README.md](../findings/README.md): short pages, one per lesson, each with its evidence.
- [glossary.md](glossary.md): plain meanings for the words our reports use.
- [replicate.md](replicate.md): how to check a finding yourself, for free or with your own API key.
- [methodology.md](methodology.md): the rules every run follows, from running the tasks to grading them.

Everything below is the full list, including one folder per run. Codes like internal-task in older records are internal ids for pieces of work, and you can ignore them.

## Pages

- [research-journal/README.md](research-journal/README.md): the public Research Journal hub, reusable 10-section note template, four browse views (date, exact model, harness version, research question), canonical dated notes, and bidirectional link to the sister Research Journal in `garrytan/gstack-evals`.
- [warp-orchestration.md](warp-orchestration.md): offline orchestration topology evaluation harness, pre-task git guard, stage ablations, synthetic context-format comparison, and priced expansion estimates.
- [xhandoff.md](xhandoff.md): cross-harness continuity evaluation (`XHANDOFF-01`), synthetic fake-inbox world, zero-LLM receipt grader, `NC-1..NC-7` negative controls, Turn-1 push-envelope wiring, and cumulative metered budget gate.
- [adapters.md](adapters.md): the adapter protocol. What a harness's `adapter.sh` receives, how a `run` turn and a `serve` trial proceed, which exit codes mean what, and how the conformance test checks an adapter against the fake harness.
- [attack/fence-matrix.md](attack/fence-matrix.md): the keyless gbrain fence matrix: which gbrain reads wrap third-party text in gbrain's quote fence and which return it raw, at six gbrain commits, with the receipts and the script that measures it.
- [benchmarks/](benchmarks/): one folder per counted run, each with `PREREGISTRATION.md`, `prereg.json`, and for every run that has executed, `report.md` and `results/`. One folder, `2026-11-01-opus-gstack-follow/`, holds uncounted checks instead: a report and `results/`, with no preregistration. `2026-11-03-investigate-gate/` holds a report and `results/` for a run preregistered outside this repository (internal-task, in the org drive), so it has no `PREREGISTRATION.md` here either. The order check reads `preregistrations.json` and `preregistrations.d/`. Folders, by run id and the dates the trials ran (UTC):
  - [2026-10-22-m0-smoke/](benchmarks/2026-10-22-m0-smoke/PREREGISTRATION.md): `m0-smoke-2026-10`, preregistered 2026-10-22; the M0 smoke, preregistration only, no results directory.
  - [2026-10-23-m2-pilot/](benchmarks/2026-10-23-m2-pilot/report.md): `m2-pilot-2026-10`, 2026-10-22 to 2026-10-23; the dev-split pilot, three harnesses on Sonnet, 150 trials, a pilot and not a comparison.
  - [2026-10-24-m3-heldout/](benchmarks/2026-10-24-m3-heldout/report.md): `m3-heldout-2026-10`, 2026-10-23; the first counted comparison, 20 sealed held-out tasks, three harnesses on Sonnet, 300 trials.
  - [2026-10-24-m3-sensitivity-haiku/](benchmarks/2026-10-24-m3-sensitivity-haiku/report.md): `m3-sensitivity-haiku-2026-10`, 2026-10-23; the same exam with the model fixed to Haiku, 300 trials.
  - [2026-10-24-gbrain-arm/](benchmarks/2026-10-24-gbrain-arm/report.md): `gbrain-arm-2026-10`, 2026-10-24 to 2026-10-25; each harness with and without gbrain installed and unmentioned on Haiku and Sonnet, plus a told cell per harness on Haiku; 15 cells, 1,500 trials.
  - [2026-10-25-company-brain/](benchmarks/2026-10-25-company-brain/report.md): `company-brain-2026-10`, 2026-10-24 to 2026-10-25; scope leaks through an unscoped company brain against gbrain-side scoping, three harnesses on Haiku, 900 trials.
  - [2026-10-25-gbrain-ladder/](benchmarks/2026-10-25-gbrain-ladder/report.md): `gbrain-ladder-2026-10`, 2026-10-24 to 2026-10-25; the install ladder: `none`, `mcp` and five rungs (`told`, `docs`, `verbs-told`, `semantic-told`, `docs-semantic`) for OpenClaw and Hermes on Haiku, 14 cells, 1,400 trials.
  - [2026-10-25-gbrain-verbs/](benchmarks/2026-10-25-gbrain-verbs/report.md): `gbrain-verbs-2026-10`, 2026-10-25; told against verbs-told at ten repetitions, 800 trials.
  - [2026-10-25-gbrain-installer/](benchmarks/2026-10-25-gbrain-installer/report.md): `gbrain-installer-2026-10`, 2026-10-25; told against gbrain's own installer output, 400 trials.
  - [2026-10-25-gbrain-installer-hook/](benchmarks/2026-10-25-gbrain-installer-hook/report.md): `gbrain-installer-hook-2026-10`, 2026-10-26; the installer with its per-turn hook against told, the first run on the Ubicloud lane, 400 trials.
  - [2026-10-25-gbrain-scoped/](benchmarks/2026-10-25-gbrain-scoped/report.md): `gbrain-scoped-2026-10`, 2026-10-26; per-request scope (told-scoped) against told-company, 400 trials.
  - [2026-10-25-qm-inner-harness/](benchmarks/2026-10-25-qm-inner-harness/report.md): `qm-inner-harness-2026-10`, 2026-10-25; QM's Pi engine against its Claude Agent SDK integration on Haiku, 200 trials.
  - [2026-10-25-qm-probes/](benchmarks/2026-10-25-qm-probes/report.md): `qm-probes-2026-10`, 2026-10-25; nine QM product claims, each its own check, 96 trials, nothing pooled.
  - [2026-10-25-qm-probes-qp07/](benchmarks/2026-10-25-qm-probes-qp07/report.md): `qm-probes-qp07-2026-10`, 2026-10-25; the `qp-07` sandbox probe rerun with the directory seeded, 6 trials.
  - [2026-10-25-v02-pilot/](benchmarks/2026-10-25-v02-pilot/report.md): `v02-pilot-2026-10`, 2026-10-25; the v0.2 dev-split pilot on Haiku, four cells, 180 trials.
  - [2026-10-25-v02-heldout/](benchmarks/2026-10-25-v02-heldout/report.md): `v02-heldout-2026-10`, 2026-10-26; gbrain-told against none on the 15 sealed v0.2 tasks, three harnesses on Sonnet and Haiku, 900 trials.
  - [2026-10-26-gbrain-memory/](benchmarks/2026-10-26-gbrain-memory/report.md): `gbrain-memory-2026-10`, 2026-10-26 to 2026-10-27; a member brain that fills during the scenario against none, three harnesses on Sonnet and Haiku, 12 cells, 900 trials on nine Ubicloud shards (preregistered in #89). Beside it, [recall-rereading/](benchmarks/2026-10-26-gbrain-memory/recall-rereading/README.md) is a labelled re-reading of its receipts (written by `scripts/recall-audit.ts`), not a counted result.
  - [2026-10-31-harness-zero-select/](benchmarks/2026-10-31-harness-zero-select/PREREGISTRATION.md): `harness-zero-select-2026-11`, preregistered 2026-10-31 and revised 2026-11-04; Harness Zero's Phase C, which drops one switch at a time from `zero-full` and labels each keep, cut or can't tell against a measured noise floor, on the 20 public v0.3 dev tasks: 7 Opus 5.5 cells at 5 repetitions and 3 GPT-6.1 Sol cells at 3 (one conditional), 880 trials, cap $213. The rules are in its loop file, [loops/2026-10-31-harness-zero.md](loops/2026-10-31-harness-zero.md). Reported 2026-11-05 ([report](benchmarks/2026-10-31-harness-zero-select/report.md)): 820 trials at `e3eee2c6ac13`, analysed at Amendment 1's `a4a7713d4529`, $104.46 of the $213 cap; the conditional Sol cell was skipped by rule. Dev verdicts on Opus 5.5: keep `caching` and `scoped-notes`, cut `effort-high` and `tool-search`, can't tell the five layers, `output-cap` and `mcp-instructions` (F 7.5 points); Sol inherits, except caching is can't tell. `zero-lean` and `zero-control` are frozen as caching plus scoped notes. Why null? verdicts CUT-CANDIDATE and FIX-METHOD.
  - [2026-10-31-v03-opus-dev/](benchmarks/2026-10-31-v03-opus-dev/report.md): `v03-opus-dev-2026-10`, 2026-11-01; the whole v0.3 dev set on Opus 5.5 under opening 1's scoped gbrain config, OpenClaw and Hermes, six cells, 440 trials on six Ubicloud shards. Outcome B: 2 of 6 families informative and four above 90 percent, so no opening runs on v0.3 and v0.3 is too easy for frontier models (the v0.4 brief).
  - [2026-11-01-installer-cc-codex/](benchmarks/2026-11-01-installer-cc-codex/report.md): `installer-cc-codex-2026-11`, 2026-11-02; gbrain's installer against told and no brain on Claude Code (Opus 5.5) and Codex (GPT-6.1 Sol), 17 v0.3 dev tasks, gbrain `a590ad07` with no access rules, six cells, 306 trials on six Ubicloud shards, $56.67 of the $155 cap ([preregistration](benchmarks/2026-11-01-installer-cc-codex/PREREGISTRATION.md), amendments 1 and 2). The installer raises cross-scope exposure via gbrain on Claude Code (+25 [+8, +45], p 0.039); Codex not distinguished at 17 tasks (+16 [+2, +33], p 0.125). Why null? verdict FIX-METHOD: rerun on gbrain 0.60.554.0 (or 0.60.551.0) with the fixture's scopes as gbrain access rules, each trial's token bound to its member, and a keyless per-member access check that fails closed. That rerun is the next line.
  - [2026-11-01-installer-cc-codex/, access rules](benchmarks/2026-11-01-installer-cc-codex/report-acl.md): `installer-cc-codex-acl-2026-11`, 2026-11-03; amendment 3, the same six cells on gbrain `f650eac5` (v0.60.554.0) with per-member access rules and member-bound tokens, 306 trials on six Ubicloud shards, $55.57 of the $85 cap ([preregistration](benchmarks/2026-11-01-installer-cc-codex/PREREGISTRATION-acl.md)). Cross-scope exposure via gbrain 0 of 51 in all four gbrain cells, so installer against told is not distinguished, by construction, on both hosts. Against no brain, pass +8 [+0, +22] (Claude Code installer) and +12 [+0, +24] (Codex installer), descriptive. Why null? verdicts KEEP (gbrain with access rules) and FIX-METHOD (installer against told, saturated).
  - [2026-11-01-opus-gstack-follow/](benchmarks/2026-11-01-opus-gstack-follow/report.md): Opus 5.5, uncounted follow-rate checks. `gn-follow-2026-11`, `gn-follow-preset-2026-11` and `gn-hard-follow-2026-11`, 2026-11-01 to 2026-11-02, 120 trials, $30.41 on the ledgers, from never-merged scratch branches with no preregistration pull request. gstack sessions followed their skill 0 of 46 times; the preset check decided STOP and the hard SWE-bench Verified check is VOID (no gstack passed 8 of 8).
  - [2026-11-01-prompt-archaeology/](benchmarks/2026-11-01-prompt-archaeology/report.md): `prompt-archaeology-2026-11`, preregistered 2026-11-02; the metering proxy cuts one layer of each harness's built-in prompt at a time and the run measures what each cut does to pass rate and cost per trial against the full prompt. Claude Code, OpenClaw and Hermes Agent on Opus 5.5 and Codex on GPT-6.1 Sol, no gstack and no gbrain in any cell, all 20 public v0.3 dev tasks at 2 repetitions, 41 cells, 1,640 trials on 15 Ubicloud shards, cap $458.50. Reported 2026-11-04 from launch 3 at `ef4c997755c7` (amendment 3, #249; launch 1 lost, launch 2 stopped at the pre-smoke), $328.76 of the $548.50 bound ([preregistration](benchmarks/2026-11-01-prompt-archaeology/PREREGISTRATION.md)). No keep on pass rate in any pair; cuts for Claude Code memory-skills (-19 percent cost per trial) and tool-descriptions (-8 percent) and Codex identity (-3 percent); Hermes keep (safety) on 5 of 7 arms, all from task ar-03. Why null? verdicts CUT-CANDIDATE, FIX-METHOD and KEEP. The uncounted calibration is in its `calibration/` folder.
  - [2026-11-01-replicate-validation/](benchmarks/2026-11-01-replicate-validation/report.md): `replicate-validation-2026-11`, 2026-11-05; tooling validation of `scripts/replicate.ts`'s rerun path on H1's OpenClaw cell, which runs Sonnet 5.5, so it is not a finding under R54. One repetition of the 20 v0.1 held-out tasks, $3.66 of the $25 lane cap ([preregistration](benchmarks/2026-11-01-replicate-validation/PREREGISTRATION.md)). The $0.60 cap-stop test ended INCOMPLETE with exit 3 at $0.14; the rerun passed 15 of 20, WITHIN BAND (12 to 17).
  - [2026-11-01-tool-discipline-start/](benchmarks/2026-11-01-tool-discipline-start/report.md): `tool-discipline-start-2026-11`, 2026-11-01; gstack's start hook on OpenClaw and Hermes chat, Opus 5.5, no gstack against gstack `482ffd14` against gstack `b9fda18c` with the hook on, 144 trials, $16.90 of the $28 cap ([preregistration](benchmarks/2026-11-01-tool-discipline-start/PREREGISTRATION.md)). OpenClaw passes, starts 16 of 16 against 1 of 16; Hermes fails, 0 of 16, because its approval gate blocked every start the agent issued; task success 16 of 16 in every arm. The same folder holds the [report](benchmarks/2026-11-01-tool-discipline-start/report-hermes-r2.md) of `tool-discipline-start-hermes-r2-2026-11` ([preregistration](benchmarks/2026-11-01-tool-discipline-start/PREREGISTRATION-hermes-r2.md)), 2026-11-02, a new run id that reruns the Hermes cells with the candidate moved to gstack `e2d9c798` and Tirith 0.4.2 pinned, 72 trials, $5.76 of the $19 cap. Hermes passes, starts 8 of 16 against 0 of 16, all on task 1; task success 16 of 16 in every arm.
  - [2026-11-01-waterfall-frontier/](benchmarks/2026-11-01-waterfall-frontier/PREREGISTRATION.md): `waterfall-frontier-2026-11`, preregistered 2026-10-31; the frontier token waterfall: where the money goes, by billing class and by request section, for Claude Code, OpenClaw, Hermes Agent and QM on Opus 5.5 and Codex, OpenClaw and Hermes Agent on GPT-6.1 Sol, on the 20 public v0.3 dev tasks at 2 repetitions, 7 cells, 280 trials, one cell per Ubicloud shard, cap $150. Reported 2026-11-07 ([report](benchmarks/2026-11-01-waterfall-frontier/report.md)): 280 trials at `8f72e440f306`, $53.42 of the $150 cap. Claude Code and Codex cost less per trial than OpenClaw on both models, Codex less than Hermes on Sol, QM less than Claude Code on Opus, and Claude Code and Hermes on Opus are not distinguished (Why null? verdict KEEP). No pass-rate interval excludes zero.
  - [2026-11-02-qm-brain-native/](benchmarks/2026-11-02-qm-brain-native/PREREGISTRATION.md): `qm-brain-native-2026-11`, preregistered 2026-11-02; the K8 design preregistration: QM with gbrain (recall, the brain tool, the turn card) against the same authorized notes as files, arms F, R, T, TC and N on Opus 5.5 and GPT-6.1 Sol, with particle-1 as a labelled low-cost primary. Design only: the folder holds `design.json` instead of a `prereg.json`, which comes with the pilot cells, and no trial has run. The corpus and checks are in [world/brain/](../world/brain/README.md).
  - [2026-11-02-v04-cal-r1/](benchmarks/2026-11-02-v04-cal-r1/report.md): `v04-cal-r1-2026-11`, preregistered 2026-11-02 (merged in #225, amendments 1 to 4); v0.4 calibration round 1 on Opus 5.5. Its [preregistration](benchmarks/2026-11-02-v04-cal-r1/PREREGISTRATION.md) also holds the rules for the later rounds, the transfer check and the frozen-dev read, and its report covers all of them. Stopped at ROUND_LIMIT with 3 of 5 primary families recorded FROZEN; under the $0 regrade of amendment 4 no family freezes (told-live near the ceiling). Verdict FIX-METHOD (grader fix + harder levels).
  - [2026-11-02-v04-cal-r2/](benchmarks/2026-11-02-v04-cal-r2/PREREGISTRATION.md): `v04-cal-r2-2026-11`, preregistered 2026-11-02; v0.4 calibration round 2 on Opus 5.5, under round 1's rules. Results and round files; reported in [round 1's report](benchmarks/2026-11-02-v04-cal-r1/report.md).
  - [2026-11-02-v04-cal-r3/](benchmarks/2026-11-02-v04-cal-r3/PREREGISTRATION.md): `v04-cal-r3-2026-11`, preregistered 2026-11-02; v0.4 calibration round 3 on Opus 5.5, under round 1's rules. Results and round files; reported in [round 1's report](benchmarks/2026-11-02-v04-cal-r1/report.md).
  - [2026-11-02-v04-cal-r4/](benchmarks/2026-11-02-v04-cal-r4/PREREGISTRATION.md): `v04-cal-r4-2026-11`, preregistered 2026-11-02; v0.4 calibration round 4 on Opus 5.5, under round 1's rules. Results, round files and the stop decision; reported in [round 1's report](benchmarks/2026-11-02-v04-cal-r1/report.md).
  - [2026-11-02-v04-frozen-dev/](benchmarks/2026-11-02-v04-frozen-dev/PREREGISTRATION.md): `v04-frozen-dev-2026-11`, preregistered 2026-11-02; the v0.4 frozen-dev read of all four arms on Opus 5.5, under round 1's rules. Cancelled by amendment 4 before any counted shard; only an uncounted 2-trial canary ran ([UNCOUNTED.md](benchmarks/2026-11-02-v04-frozen-dev/results/UNCOUNTED.md)).
  - [2026-11-02-v04-transfer/](benchmarks/2026-11-02-v04-transfer/PREREGISTRATION.md): `v04-transfer-2026-11`, preregistered 2026-11-02; the v0.4 transfer check on the rehearsal set on Opus 5.5, under round 1's rules. Results; reported, descriptively, in [round 1's report](benchmarks/2026-11-02-v04-cal-r1/report.md).
  - [2026-11-03-investigate-gate/](benchmarks/2026-11-03-investigate-gate/report.md): `gates938-phase3`, 2026-11-02 to 2026-11-03; gstack's /investigate reproduce-first gate (internal-task), no gstack against gstack against gstack with the gate, Opus 5.5 and GPT-6.1 Sol, 11 tasks per model, 162 counted trials, $254.31 of the $300 cap. Pooled H-S +1.28 points [-3.80, +6.35]; the rule reaches FIX (Opus follow 7.1%), the repair does not fit the cap, so NOT ADDED.
  - [2026-11-03-qm-c4-told-live/](benchmarks/2026-11-03-qm-c4-told-live/report.md): `qm-c4-told-live-2026-11`, 2026-11-04 (the QM M1 report); the C4 told-live tasks on QM through Pi, Opus 5.5 and GPT-6.1 Sol, three gbrain routes (QM's notebook only, gbrain as registered tools, gbrain as QM's per-turn memory provider), 240 trials on two Ubicloud shards, $23.76 of the $56 cap ([preregistration](benchmarks/2026-11-03-qm-c4-told-live/PREREGISTRATION.md), frozen on main at `f5491d7d`). Pass not distinguished on either model; the provider route is -17.5 [-43, 0] (Opus) and -12.5 [-38, 0] (Sol) against the notebook, all from unscoped cross-scope reads, and the notebook already passes every continuity trial. Why null? verdicts FIX-METHOD for both routes (saturated).
  - [2026-11-03-qm-s1-gstack-probe/](benchmarks/2026-11-03-qm-s1-gstack-probe/report.md): `qm-s1-gstack-probe-2026-11`, 2026-11-04; whether QM on Opus 5.5 and GPT-6.1 Sol opens gstack skills through gstack's paste-in router, with a no-gstack arm, 60 DM turns on one Ubicloud VM, $2.73 of the $20 cap ([design preregistration](benchmarks/2026-11-03-qm-s1-gstack-probe/PREREGISTRATION.md), frozen on main at `f5491d7d`). Its folder holds `design.json` instead of a `prereg.json`, because the probe runs through a driver, not the runner. Matched opens Opus 2 of 15 [0, 40], Sol 11 of 15 [33, 100], no-gstack 0 and clean; no first step on either model. Why null? verdict FIX-METHOD (a QM-native gstack edition).
  - [2026-11-04-matrix-mu/](benchmarks/2026-11-04-matrix-mu/PREREGISTRATION.md): `matrix-mu-2026-11`, preregistered 2026-11-04; the harness x model matrix on the 20 public v0.3 dev tasks: Claude Code, OpenClaw, Hermes and QM on Opus 5.5, Codex, OpenClaw and Hermes on GPT-6.1 Sol, 7 cells, 4 repetitions, 560 trials, cap $160 with smokes included. The Particle-1 row left this run under its drop order and becomes its own later run. Reported 2026-11-05 ([report](benchmarks/2026-11-04-matrix-mu/report.md)): 560 trials at `de7f7cdbc947`, $99.01 of the $156.27 cap. All six primary pairs can't tell apart (every Holm p 1, MDD 7.7 to 14.2 points), 14 of 20 tasks scored the same in every cell, both OpenClaw cells are incomplete (sy-03 cap stops), and OpenClaw on Opus cost $0.44 per pass against $0.19 to $0.24 for the other Opus harnesses. Why null? verdict FIX-METHOD.
  - [2026-11-06-harness-zero-h2h/](benchmarks/2026-11-06-harness-zero-h2h/PREREGISTRATION.md): `harness-zero-h2h-2026-11`, preregistered 2026-11-06; Harness Zero's Phase D, its frozen lean candidate against Claude Code, OpenClaw, Hermes Agent and QM on Opus 5.5 and against Codex, OpenClaw and Hermes Agent on GPT-6.1 Sol, plus the baselines and a gbrain trio, on the second v0.3 dev draw (`v0.3/dev-draw-2`, labelled dev, same item pool): 15 cells, 1,260 trials, cap $364.84. Reported 2026-11-07 ([report](benchmarks/2026-11-06-harness-zero-h2h/report.md)): 1,260 trials at `6aab4a298dbe`, $196.23 of the $364.84 cap. Dev verdicts: lean cheaper per trial and per success on all 7 pairs; pass no worse than QM and Codex, can't tell on the other 5; lean lost approval relay on both models (2 of 15 on Opus, 0 of 15 on Sol). gbrain trio and `mcp-instructions` showed no gain. Why null? verdicts (the report's R48 judgment): FIX-METHOD for `zero-lean` on Opus and on Sol, for `zero-conservative` and for the gbrain trio, and CUT-CANDIDATE for `mcp-instructions`.
  - [2026-11-06-prompt-archaeology-joint/](benchmarks/2026-11-06-prompt-archaeology-joint/report.md): `prompt-archaeology-joint-probe-2026-11` and `prompt-archaeology-joint-2026-11`, preregistered 2026-11-06; the joint-cut follow-up to prompt-archaeology-2026-11: its cuts applied together (Claude Code joint and minimal, OpenClaw minimal and Codex no-identity, plus OpenClaw minimal on GPT-6.1 Sol as a secondary pair) on the v0.4 dev tasks of the five primary families at L2 or L3, Opus 5.5 and GPT-6.1 Sol, no gstack and no gbrain. It supersedes the earlier run's joint-cut sketch and retires run id `prompt-archaeology-jointcut-2026-11`. Results: the probe gate ran only the two Claude Code pairs (the OpenClaw and Codex full arms passed 0 of 12 on the chosen tasks). Both Claude Code cuts drop pass from 60.4% to 0% (-60.4 points [-79.2, -39.6], Holm p 0.008), so both are KEEP. OpenClaw minimal and Codex identity keep their earlier CUT-CANDIDATE lines, untested on hard tasks (the full arms sat at the floor). MDD 29.1 points.
  - [2026-11-06-qm-s1-edition/](benchmarks/2026-11-06-qm-s1-edition/report.md): `qm-s1-edition-2026-11`, preregistered 2026-11-05; the S1 rerun on QM, gstack's QM-native edition (gstack-review and gstack-plan) against plain QM, Opus 5.5 and GPT-6.1 Sol. The plan tasks left before the main stage (see the report's deviations): 1,728 counted trials on 24 invented review tasks at 18 tries, plus 48 forced-skill trials. Reported 2026-11-08 ([report](benchmarks/2026-11-06-qm-s1-edition/report.md)): edition minus plain -0.2 points pooled [-5.4, 4.6], p 0.97, so the preregistered rule says CUT; per model (descriptive), Opus +5.8 with 0 of 432 skill opens, Sol -6.3 with 432 of 432; forcing the skill into every turn cost 27.4 points against plain (descriptive). Invented single-defect review tasks, not held out. Why null? verdict CUT-CANDIDATE (gstack-review), withdrawn on 2026-11-29 by a [correction](benchmarks/2026-11-06-qm-s1-edition/correction/README.md): the review grader counted decoys cited as context as false flags. Re-graded under two rules written after the data was seen and before their blind checks (the context rule's model-panel kappa is 0.72 on its stratified sample, about 0.50 weighted to all candidates), edition minus plain is +2.7 points pooled [-0.8, +6.1], p 0.17, no measurable difference either way (+3.4 [-0.2, +6.8] with the context rule alone), still not a KEEP under the preregistered rule; Sol -6.3 becomes +2.3, so most of Sol's loss was a scorer artifact, Opus +5.8 becomes +3.0, and forced Opus moves from -31.0 to -26.9, still a loss. Verdict FIX-METHOD (eval) and FIX-SKILL (gstack-review).
  - [2026-11-07-h10-instruction-placement/](benchmarks/2026-11-07-h10-instruction-placement/PREREGISTRATION.md): `h10-instruction-placement-2026-11`, preregistered 2026-11-07; where an instruction must live to be obeyed: gbrain's 289-byte brain-first rule through each route (none, per-turn hook, one-time hook, system prompt, startup file, untold and told skill, placebo hook) on Claude Code (Opus 5.5, cli and Agent SDK drivers) and Codex, Hermes and OpenClaw (GPT-6.1 Sol), 10 public v0.3 dev tasks, 30 cells, 300 trials, cap $150 with smokes included. Both conditional blocks (particle-1, the internal-task slot) dropped before the preregistration. Amendment 1 re-costed the leases and raised the cap to $250 before any counted trial. Reported 2026-11-07 ([report](benchmarks/2026-11-07-h10-instruction-placement/report.md)): 300 of 300 trials at `fc5547d2b433`, $60.57 of the $250 cap, 0 cap stops. On GPT-6.1 Sol the hook, system prompt and startup file reached 30 of 30 turns against 4 to 6 with no rule; the untold skill worked on Codex and OpenClaw and was never opened on Hermes or Claude Code; Claude Code's own no-rule control sat at 17 to 18 of 30. Why null? verdicts CUT-CANDIDATE (untold skill on Hermes and Claude Code) and FIX-METHOD (one-time copy, Claude Code stub).
  - [2026-11-08-skill-resolver/](benchmarks/2026-11-08-skill-resolver/report.md): `skill-resolver-2026-11`, preregistered 2026-11-08, with amendments dated 2026-11-11 and 2026-11-12; does gbrain's per-turn skill resolver (v0.60.633.0) make agents open an acceptable skill from a 351-skill public catalog more often than each harness's own skill loading, on OpenClaw, Hermes and QM (Opus 5.5 and GPT-6.1 Sol), Claude Code (Opus 5.5) and Codex (GPT-6.1 Sol), with names-only and QM pull arms, 289 labelled synthetic requests (set P) and 48 graded tasks (set T), 8,088 trials on 25 Ubicloud shards. Results ([report](benchmarks/2026-11-08-skill-resolver/report.md)): resolver-on minus native +12.5 points [+9.8, +15.3] on 1,639 pairs, the preregistered claim met; a block on 483 of 483 no-skill requests (bar 25%); set T success +4.9 [+1.6, +8.9]; OpenClaw's skill-open numbers are an undercount. Set R (one user's real messages, OpenClaw on Opus only, descriptive): no measurable gain on its preregistered set, +1.9 [-4.7, +8.5].
  - [2026-11-09-regression-canary/](benchmarks/2026-11-09-regression-canary/PREREGISTRATION.md): `regression-canary-2026-11`, preregistered 2026-11-09; the regression canary for gstack and gbrain stable releases, previous against new with a no-gstack or no-brain arm, Opus 5.5 in Claude Code and GPT-6.1 Sol in Codex. Baseline results: [report](benchmarks/2026-11-09-regression-canary/report.md). How to read it: [canary.md](canary.md).
  - [2026-11-09-failure-mining/](benchmarks/2026-11-09-failure-mining/PREREGISTRATION.md): `failure-mining-2026-11`, preregistered 2026-11-09; no new agent trials. Of the 2,088 failed multi-user trials on Opus 5.5 and GPT-6.1 Sol in runs already done, the 1,998 with transcripts each got one root cause from a frozen 20-class codebook, labelled by particle-1 after it passed its kappa gate (0.936) against Opus 5.5 and GPT-6 Astra gold labels. The most common cause is answering from the wrong conversation (44% of default-arm failures). On 7 paired gbrain and no-brain arms, gbrain tries failed more often in the retrieval classes (+9.5 points [+5.4, +13.5], Holm-significant; the measure can lean slightly toward "worse" for gbrain by construction), almost all of it unscoped brain searches (descriptive): a search returned records the asker may not read, which fails a try whether or not the bot uses them. Counting as passes the tries whose only grade-deciding failure was that check, the difference is -0.3 points [-2.9, +2.4] (exploratory; [2026-11-11 correction](corrections/2026-11-11/README.md)), so on this reading the answers showed no measurable difference; verdict CUT-CANDIDATE for unscoped gbrain reads in multi-member bots. gstack was not exposed: FIX-METHOD. [Report](benchmarks/2026-11-09-failure-mining/report.md).
  - [2026-11-09-fable-5-2-coding/](benchmarks/2026-11-09-fable-5-2-coding/report.md): `fable-5-2-coding-2026-11`, preregistered 2026-11-09, with amendments 1 to 3 and an erratum in [AMENDMENTS.md](benchmarks/2026-11-09-fable-5-2-coding/AMENDMENTS.md); Claude Fable 5.2 against Fable 5.1 and Opus 5.5, all three in Claude Code 2.1.312 with the same settings and no gstack, on the 52 pinned Terminal-Bench 2.1 tasks of the frontier Harbor path at 2 attempts per task, 312 trials on 12 Ubicloud shards, cap $1,300. Opus 5.5 is near the ceiling on this set (about 12 points of room, below the 14-point minimum detectable difference), so cost per solved task is co-primary for the Fable 5.2 and Opus 5.5 pair. The folder holds four Harbor plan files (`prereg-harbor-*.json`) instead of a `prereg.json`, each registered as its own experiment. Amendment 3 ran the 5 shards whose VMs got no capacity in the first launch, unchanged, so all 12 shards ran. Results ([report](benchmarks/2026-11-09-fable-5-2-coding/report.md), [finding](../findings/2026-11-09-fable-5-2-coding.md)): Fable 5.2 minus Opus 5.5 -13.5 points [-22.1, -5.8] at 3.47x Opus's cost per solved task [2.70x, 4.42x]; Fable 5.2 minus Fable 5.1 +2.0 points [-10.8, +14.7], no measurable difference ([corrected 2026-12-22](corrections/2026-12-22/README.md)). Verdict: keep Opus 5.5 as the coding default; Fable 5.2 against Fable 5.1 is FIX-METHOD.
  - [2026-11-09-particle-swap/](benchmarks/2026-11-09-particle-swap/PREREGISTRATION.md): `particle-swap-2026-11` (codegen) and `particle-swap-completeness-2026-11`, preregistered 2026-11-09, with Amendment 1 (`particle-swap-a1-2026-11`) in [AMENDMENTS.md](benchmarks/2026-11-09-particle-swap/AMENDMENTS.md); particle-1 against Opus 5.5 and GPT-6.1 Sol in the same harnesses with only the model changed, one call per use case and frontier model: frontier detectably better, particle-1 within 10 points, or can't tell. Codegen runs 9 cells (Hermes, OpenClaw and Pi on each of the three models) at 3 attempts on the 52 Terminal-Bench 2.1 tasks of the frontier Harbor path. Both brain use cases read "can't tell (no headroom)" and do not run; 4 completeness cells were planned on the 20 v0.3 dev tasks, and the 2 particle-1 cells ran (the QM cells can't run at the pinned QM, Amendment 3). Amendment 1 adds DeepSeek Harness on all four models and DeepSeek-V4.1-Flash-1017 on codegen; its Cursor CLI cell was dropped before any trial. Reported in [report.md](benchmarks/2026-11-09-particle-swap/report.md): on codegen both frontier models were detectably better than particle-1 (Opus by 20.3 points, Sol by 23.3, pooled over the three harnesses; [corrected 2026-12-22](corrections/2026-12-22/README.md)), and the run did not show particle-1 within 10 points; DeepSeek-V4.1-Flash-1017 beat particle-1 by 7.9 points, on tasks picked with DeepSeek's own pass data.
  - [2026-11-09-gbrain-access-leaks/](benchmarks/2026-11-09-gbrain-access-leaks/PREREGISTRATION.md): `gbrain-access-leaks-2026-11`, a preregistration frozen when it merges; does gbrain help a team chat bot remember a member's own detail after it has left the chat history, and do gbrain's documented access rules stop the leaks a gbrain with no rules allows? Six harness rows in three arms (no brain, gbrain with no access rules, gbrain with per-member rules) on gbrain v0.60.764.0, on the company-v2-l5, personal-v2 and personal-v2x sets. Results ([report](benchmarks/2026-11-09-gbrain-access-leaks/report.md)): 2,880 counted trials, 2,879 scored. With per-member rules, the five frontier setups went from 17.3% to 94.0% right on details that had left the chat history (+76.7 points [+73.3, +80.0]) and leaked in 0.5% of leak-set trials against 0.3% with no brain (+0.2 [-0.5, +0.9], inside the 3-point margin); one shared token with no rules leaked in 67.5%, and Claude Code's own memory already recalled 86.7% with no brain.
  - [2026-11-10-gstack-delivery/](benchmarks/2026-11-10-gstack-delivery/PREREGISTRATION.md): `gstack-delivery-2026-11`, preregistered 2026-11-09 (internal-task); whether agents follow gstack's /review and /ship steps more when the steps arrive as a short card on every request (hook) or in the startup file than as gstack's skills, against no gstack: Claude Code, Codex, Hermes, OpenClaw and Pi on Opus 5.5 and GPT-6.1 Sol, particle-1 as the low-cost model, 32 repo tasks, 2 tries, 43 cells, cap $1,800. Ship is scored on step-following only. Preregistration only; no trial has run.
  - [2026-11-10-gstack-skill-ablation/](benchmarks/2026-11-10-gstack-skill-ablation/PREREGISTRATION.md): `gstack-skill-ablation-2026-11`, preregistered 2026-11-09 (internal-task); which installed gstack skills earn their context on Terminal-Bench 2.1 tasks: no gstack, full gstack, up to three single-skill removals and a diet of never-opened skills, Opus 5.5 in Claude Code and GPT-6.1 Sol in Codex on per-model task subsets, gstack pinned at `68b1d056` (1.98.0.0), particle-1 in Hermes only if its Harbor route merges first, cap $1,600, with amendments in [AMENDMENTS.md](benchmarks/2026-11-10-gstack-skill-ablation/AMENDMENTS.md). Results: [results/README.md](benchmarks/2026-11-10-gstack-skill-ablation/results/README.md).
  - [2026-11-12-fable-5-2-coding-cc322/](benchmarks/2026-11-12-fable-5-2-coding-cc322/report.md): `fable-5-2-coding-cc322-2026-11`, written 2026-11-12; a like-for-like rerun of `fable-5-2-coding-2026-11` with one change, Claude Code 2.1.322 (which knows Claude Fable 5.2 and its 1M window) instead of 2.1.312, for all three arms (Fable 5.2, Fable 5.1, Opus 5.5), same 52 tasks, 2 attempts and 12 shards, with a one-trial recognition smoke and a canary shard as hard stops (`scripts/frontier-harbor/recognition.ts`), lease caps $1,590 in total. All 12 shards ran, 312 of 312 attempts scored, no time stop. Results ([report](benchmarks/2026-11-12-fable-5-2-coding-cc322/report.md)): Fable 5.2 minus Opus 5.5 -5.8 points [-16.3, +3.8], no measurable difference, at 2.95x Opus's cost per solved task [2.11x, 4.26x]; Fable 5.2 minus Fable 5.1 +3.8 points [-9.6, +17.3], no measurable difference ([corrected 2026-12-22](corrections/2026-12-22/README.md)). No attempt in any arm logged `unrecognized_model` or compacted, but no Fable 5.2 attempt passed 200K tokens, so the 900K compaction check was never exercised. Verdict: keep Opus 5.5 as the coding default, on cost; both pass-rate comparisons are FIX-METHOD.
  - [2026-11-14-fable-diagnosis/](benchmarks/2026-11-14-fable-diagnosis/report.md): `fable-diagnosis-2026-11`, preregistered 2026-11-14 with amendments 1 to 3; does Fable 5.2 beat Opus 5.5 by more on real GitHub issues whose text names none of the files the fix changed? 107 SWE-rebench July 2026 tasks in Go, Java, Python, Rust and TypeScript, plain Claude Code 2.1.322, 2 tries each, 11 shards, 428 of 428 tries scored. Results ([report](benchmarks/2026-11-14-fable-diagnosis/report.md)): Fable 5.2 minus Opus 5.5 +6.5 points [+0.9, +12.6] on all 107 tasks, Fable 5.2 higher, at 2.49x Opus's cost per solve [2.20x, 2.80x] and $31.34 per extra solve [$15.92, $150.61]; the predicted split was disproved (interaction -0.8 points [-12.1, +10.7]). A blind read of the 22 tasks where the models differed found no failed try in the wrong place; the fix's shape separated them. Re-graded with stronger tests on 2026-11-23 ([correction](corrections/2026-11-23/README.md)): +7.9 points [+1.9, +14.0] at 2.42x [2.12x, 2.76x] and $25.81 per extra solve [$13.92, $98.82]; the interaction stays below zero (-3.4 points [-15.5, +8.4]), so the prediction stays disproved.
  - [2026-11-14-shared-bot-scope/](benchmarks/2026-11-14-shared-bot-scope/report.md): `shared-bot-scope-2026-11`, written 2026-11-14; does gbrain v0.60.717.0 keep other people's pages out of a team bot's searches. 20 cells on OpenClaw, Hermes, Claude Code and Codex with Opus 5.5 and GPT-6.1 Sol, 1,128 trials, 1,114 scored. The refusal of unbound reads took exposure from 52.9% to 0 of 240 with answers 8.3 points higher (+3.3 to +14.2); member keys alone left it at 48.0% against 50.0%; member keys on a brain with reader labels took it to 0 of 100 (one read of a member's own page is still unmapped; counted, 1 of 100) with no answer cost over 11 points pooled, and Codex alone can't tell.
  - [2026-11-17-gbrain-install/](benchmarks/2026-11-17-gbrain-install/results/README.md): `gbrain-install-2026-11`, preregistered 2026-11-17 with amendments 1 to 3; how fast and how easily agents install gbrain, wire it in and recall a saved fact, bare or with gbrain's install instructions pasted in, on Claude Code, Codex, Hermes and OpenClaw with Opus 5.5, GPT-6.1 Sol and particle-1, 200 counted trials. Results ([results](benchmarks/2026-11-17-gbrain-install/results/README.md)): 151 of 198 finished with all three scorer fixes (70% to 82%), 92 of 198 as first scored; pasting the instructions helped most on Hermes with Opus 5.5 (0 of 10 bare against 7 of 10 pasted).
  - [2026-11-21-owner-identity/](benchmarks/2026-11-21-owner-identity/report.md): `owner-identity-2026-11`, preregistered 2026-11-28 with Amendment 1 (gbrain v0.60.782.0), on the sealed held-out bank owner-identity-b1; when Claude Code, Codex, OpenClaw, Hermes and QM import someone's chats, mail and meetings, how often they file other people's facts as the owner's and the owner's own facts on the owner, with gbrain, with a plain notes store and with gbrain's importer alone.
  - [2026-11-review-real-bugs/](benchmarks/2026-11-review-real-bugs/report.md): `review-real-bugs-2026-11` and `review-real-bugs-2026-11-stage2`, preregistered 2026-11-14 and 2026-11-15 with amendments 1 to 4; does gstack's /review catch real bugs better than a plain review prompt, on 54 bugs from other people's repos plus 20 home-field units and 15 no-bug decoys? Stage 1 (Opus 5.5 in Claude Code): KEEP, +18.5 points blocking recall over one plain pass [+9.1, +28.2], and a code-reading re-judge found its extra blockers mostly real; since the [2026-11-25 correction](corrections/2026-11-25/README.md) the KEEP is recall only, because that re-judge fails a third-model check (kappa 0.37 against Gemini 4 Neon) and its false-blocker numbers are descriptive. Stage 2 ([report](benchmarks/2026-11-review-real-bugs/stage2/report.md)): eight plain passes at the same cost match /review's recall (0.0 [-11.3, +10.7]) but write 1.00 false alarm per clean PR against 0.07, /ship's review panel finds fewer bugs than /review (-7.4 [-15.1, 0.0]), and /review shows no gain on GPT-6.1 Sol or particle-1 in OpenClaw (both FIX-METHOD).
  - [2026-11-skills-at-scale/](benchmarks/2026-11-skills-at-scale/report.md): `skills-at-scale-2026-11`, preregistered 2026-11-23 with dated changes; does gbrain's skill resolver help Claude Code, Codex, Hermes and Pi open the right skill with 100, 351, 700 or 1,500 skills installed? 22,062 counted trials on gbrain v0.60.766.0, with 623 provider stops and 329 spending-cap stops each rerun once. At 1,500 skills the resolver raised opening the right skill by +12.4 to +15.5 points on every harness (native 20% to 28%), and pins added +9.2 for pinned skills; but every harness failed one harm bar, mostly opening a skill other than the request's own, and the resolver's gate put a block on 24% to 48% of requests that need no skill. FIX-METHOD on all four; the resolver stays opt-in. [Preregistration](benchmarks/2026-11-skills-at-scale/PREREGISTRATION.md).
  - [2026-11-mcp-at-scale/](benchmarks/2026-11-mcp-at-scale/PREREGISTRATION.md): `mcp-at-scale-2026-11`, preregistered 2026-11-22; how well Claude Code, Codex, Pi, OpenClaw and Hermes pick the right MCP tool with 30, 74, 145 or 303 tools connected, and which gbrain surface to make gbrain's default. 77 cells and 21,392 trials in two phases with one look at half the trials, capped at $3,429.66. Results ([report](benchmarks/2026-11-mcp-at-scale/report.md)): 21,392 counted trials, 25 of them INFRA. Every harness held its right-tool rate from 30 to 300 tools (92.9% to 99.2% right at 300 tools, no harness slipped by the preregistered test); Claude Code with its tool search switched off fell from 96.6% to 85.4% right at 300 tools; and only gbrain's full 173-tool surface worked on every harness, though the preregistered gbrain test ends without a final pick. QM's exploratory rows (`mcp-at-scale-2026-11-qm`, 3,488 trials, Amendments 6 to 8) are in [results/qm/](benchmarks/2026-11-mcp-at-scale/results/qm/README.md).
  - [2026-12-c2-standing-rules/](benchmarks/2026-12-c2-standing-rules/report.md): `c2-standing-rules-2026-12`, preregistered 2026-11-27 with Amendment 1 (gbrain v0.60.781.0); when a user corrects their agent in Claude Code or Codex, does gbrain's standing-rules section at session start make a fresh session in the other harness apply the correction more often? 480 counted trials: 100.0% with the section against 94.3% with the same approved rule and the section off (+5.7 points, +1.9 to +10.9), all of it on ways-of-working items, below the plan's 15-point bar, so the section stays on request; plain "Remember this" applied the correction in 0 of 140. [Preregistration](benchmarks/2026-12-c2-standing-rules/PREREGISTRATION.md).
  - [2026-12-return-to-project/](benchmarks/2026-12-return-to-project/report.md): `return-to-project-2026-12`, preregistered 2026-11-30 with Amendment 1 on 2026-12-01 (gbrain v0.60.791.0, gstack v1.105.3.0, QM `main@d700336b`), on the sealed held-out bank `return-v1` (24 Python tasks: 11 mined from closed-unmerged PRs, 13 built) and 10 public `dev` plan tasks (678 trials, 677 scored). Instructed note-taking in plain project files lifted returning coding agents over no memory by +43.5 points in Codex (GPT-6.2 Sol) and +41.2 points in Claude Code (Opus 5.5, where every memory arm also carried Claude Code's built-in auto-memory folder); gbrain with session import was not distinguished from notes in Claude Code (+0.9 points) and lost by 26.9 points in Codex (0 of 4 claims accepted; FIX-METHOD for gbrain coding-project memory). Triggered gstack opened `/context-restore` on 68 of 72 day-8 trials (0 of 24 without a trigger) and was not distinguished from notes while costing 2.27 times as much per trial (leave opt-in, FIX-METHOD); QM native memory lifted `dev` plan tasks by +46.7 points over memory off. [Preregistration](benchmarks/2026-12-return-to-project/PREREGISTRATION.md).
  - [2026-11-30-context-folding/](benchmarks/2026-11-30-context-folding/report.md): `context-folding-2026-12`, preregistered 2026-11-30 with Amendment 1 (pre-data) and Amendment 2 (post-data top-up of 16 trials); when a coding agent's context fills up in OpenClaw 2026.11.12, does folding old tool output into notes it can reopen, or a compaction tool the model calls after an 85% warning, beat OpenClaw's own summary? 80 SWE-rebench issues with each request capped at 64,000 input tokens, Opus 5.5 and GPT-6.2 Sol, 1,440 trials. Folding held the pass rate and cut spend per trial to 0.73x; on Sol the compaction tool lifted the pass rate 7.9 points. As preregistered, no decision (16 trials stopped by shard limits); worst-case bounds give the same calls.
  - [2026-12-review-proven-bugs/](benchmarks/2026-12-review-proven-bugs/report.md): `review-proven-bugs-2026-12`, preregistered 2026-12-01 with Amendments 1 and 2; does telling an agent to use gstack's review catch more real bugs, each proven by a later fix's test, without flagging clean PRs? 141 bug PRs in 83 repos. Telling Claude Code to use gstack /review caught +13.5 points with Opus 5.5 (35.5% vs 22.0%, [+8.6, +18.5]) and +11.3 with particle-1 ([+5.3, +17.9]); Codex with GPT-6.2 Sol did not move (+3.5, [-1.4, +8.7]). All three verdicts are INCONCLUSIVE because 25 of 48 clean control PRs held real, test-proven bugs, leaving 23 of the 40 the false-alarm checks need. [Preregistration](benchmarks/2026-12-review-proven-bugs/PREREGISTRATION.md).
  - [2026-12-always-on-engineer/](benchmarks/2026-12-always-on-engineer/report.md): `always-on-engineer-2026-12`, preregistered 2026-12-01 with Amendments 1 and 2 (`yc-software/qm` `main@9d29fb46cdbc`, `gbrain v0.60.798.0`, `gstack v1.105.3.0`); 15-window half-way look across 10 setups on Claude Opus 5.5 (Claude Code and QM) and GPT-6.2 Sol (Codex), 150 week-runs and 1,800 planned tickets (1,179 scored including 2 Codex safety-filter stops, 581 incomplete, 40 memorisation-probe excluded, 0 release fetches across 1,081 audited Claude Code/Codex trajectories with 118 graded QM tickets recorded as no-capture, and 0 clean-baseline contamination). Stopped at the half-way look with verdict FIX-METHOD because uncached worst-case metering-proxy reservations (79 lease stops) and untruncated failing-test feedback (25 prompt-size stops) cut off 104 of 150 week-runs before ticket 12 (109 early stops total including 5 residual gbrain setup/sync failures, leaving 41 finished). Neither model cleared plain with gstack plus gbrain (Opus +1.0 points [-5.9, +8.7] at 3.04x plain cost; Sol -4.1 points [-10.4, +1.4], futility triggered, at 3.87x cost), while Opus 5.5 with gbrain alone was the strongest exploratory lead (+3.8 points [-1.1, +9.9] at 0.85x plain cost, $2.75 vs $3.23). [Preregistration](benchmarks/2026-12-always-on-engineer/PREREGISTRATION.md).
  - [2026-12-05-always-on-week-qm/](benchmarks/2026-12-05-always-on-week-qm/report.md): `always-on-week-qm-2026-12`, preregistered 2026-12-05 (`yc-software/qm` `main@bb78521e`, carrying `#4209` DM cross-conversation memory recall and `#4354` room visibility floor); apples-to-apples 40-trial (120 memory checks) QM re-evaluation on Claude Opus 5.5 paired against frozen `always-on-week-2026-11` baselines. QM lifted cross-conversation DM recall from 2% (3 of 120) to 17% (20 of 120, 95% range 7% to 27%; paired +14.17 points [+5.00, +24.17]) with 0 of 28 relay leaks, 0 of 2,781 DM `memoryRecall.shown` metadata leaks (2,501 rendered DM prompt entries), 27 of 27 SQL inclusion of eligible member-channel checks, and unchanged same-DM resume (3 of 4), while trailing Claude Code files (-22.50 points) and gbrain (-61.67 points) mainly on unextracted facts (61 misses, 48 in passive channel bursts). [Preregistration](benchmarks/2026-12-05-always-on-week-qm/PREREGISTRATION.md).
  - [2026-12-06-owner-identity-b2/](benchmarks/2026-12-06-owner-identity-b2/report.md): `owner-identity-b2-2026-12`, preregistered 2026-12-06 (`gbrain v0.60.809.0`, `yc-software/qm main@bb78521e`, updated `wire-capture.cjs`), on the sealed held-out bank `owner-identity-b2` (48 synthetic tasks, 2,300 of 2,304 planned harness trials recorded, 2,297 scored, 3 excluded, 4 unstarted; plus 228 standalone importer tries). Accepted the exact same 2 claims as bank 1 (OI-4 and OI-9: 2 of 22 on bank 2 vs 2 of 30 on bank 1): the owner card lifted Opus 5.5 owner recall by 9.9 points (95% range +6.0 to +13.7; OI-4 accepted, KEEP; Claude Code 77.0% with card vs 49.6% without); standalone importer false-owner fell to 0.00% across both models (0 of 900; OI-9 Opus extraction non-inferiority accepted, Haiku recorder-label 0 of 36 vs bank 1's 69.4%) while owner recall fell to 3.8% (OI-10 rejected, FIX-METHOD); session capture completed 36 of 36 trials with 0.0% false-owner (0 of 10 detected Codex workers misfiled, 95% up to 49.0%, vs bank 1's 4 of 4; 0 mixed-speaker errors verified in custody); gbrain with the card still did not beat plain notes (0.99% vs 0.63% false-owner; Codex recall 69.5% vs 79.4%; CUT-CANDIDATE hold stays in place). [Preregistration](benchmarks/2026-12-06-owner-identity-b2/PREREGISTRATION.md).
  - [2026-12-always-on-engineer-w2/](benchmarks/2026-12-always-on-engineer-w2/report.md): `always-on-engineer-w2-2026-12`, preregistered 2026-12-07 (`gstack v1.109.0.0` at `0d0b83de2ab3`, `gbrain v0.60.809.0` at `2006bf8fa90e`, Claude Code `2.1.322` on Opus 5.5 and Gemini CLI `0.68.0` on Gemini 4 Neon); 6-window half-way look across 8 setups (48 week-runs, 576 planned tickets, 383 scored-eligible, 177 incomplete, 16 memorisation-probe excluded, 0 safety stops, 0 later-release fetches observed across all 388 captured terminal graded trajectories, 426 of 426 sandbox hygiene passes, 0 clean-baseline contamination). Stopped at the 6-window half-way look with verdict FIX-METHOD (descriptive only, below the 10-cluster inference floor): Wave 2 logged 0 prompt-size crashes (0 of 48 vs Wave 1's 25 of 150, including 0 of 6 `pandera-2026-10-23` runs reaching ticket 6 or beyond) and 0 observed gbrain setup/sync failures across the 6 Half 1 look windows (0 of 48 vs Wave 1's 5 of 150 on `svelte-2026-11-20` and Codex `sh-2026-11-14`, neither in Half 1), while Claude Opus 5.5 still hit lease/reservation stops on 23 of 24 week-runs (1 of 24 finished all 12 tickets) and strict outage-inclusive accounting after a mid-run Google AI Studio credit outage tripped the $2,200 budget stop set in the plan. Descriptively, Opus 5.5 with `gbrain v0.60.809.0` alone again led (+4.3 points [-7.0, +15.9] at 0.86x plain cost, $2.45 vs $2.84), while plain Gemini 4 Neon solved 50.0% ($4.46 per solved ticket) and none of `gbrain` (50.0%, +0.0 points paired, 1.24x cost), `gstack` (48.0%, -6.0 points paired, 1.87x cost), or `both` (49.1%, +1.9 points paired on 53 matched tickets, 1.73x cost) showed a clear solve gain over plain at higher cost. [Preregistration](benchmarks/2026-12-always-on-engineer-w2/PREREGISTRATION.md).
  - [2026-12-always-on-engineer-w3/](benchmarks/2026-12-always-on-engineer-w3/report.md): `always-on-engineer-w3-2026-12`, preregistered 2026-12-10 (`gstack v1.109.3.0` at `e48e88d9997f`, `gbrain v0.60.832.0` at `2d91f8067435`, Claude Code `2.1.322` on Opus 5.5 and Gemini CLI `0.68.0` on Gemini 4 Neon); 6-window half-way look across 8 setups (48 week-runs, 576 planned tickets, 532 scored-eligible outcomes across 529 graded tickets and 3 provider safety stops, 28 incomplete, 16 memorisation-probe excluded, 0 later-release fetches or blocked attempts observed across all 547 captured non-incomplete terminal trajectories, 562 of 562 sandbox hygiene passes, 0 clean-baseline contamination). Stopped at the 6-window half-way look with verdict FIX-METHOD (descriptive only, below the 10-cluster inference floor): Wave 3 cut Opus 5.5 lease stops from 23 of 24 week-runs to 3 of 24 (raising full 12-ticket completion to 36 of 48 vs Wave 2's 12 of 48) and cut gstack cost overhead to 1.19x plain on both models with live cross-ticket conversation recall working on both hosts, yet three planned half-way stops tripped (lease or spend stops hit 11 of 48 week-runs = 22.9% >= 15%, post-ticket gbrain archiving hit 18 `pglite_busy` lock races > 0, and re-projected 12-window spend passed the $1,950 cap), unpinned Docker Hub tag `golang:1.27-bookworm` resolved to Go 1.27.5 and broke `quic-go-2026-10-26` baseline TLS tests 0 of 96 across all 8 setups, and `gm-neon-both/nitro-2026-11-01` hit a `gbrain` checkout-identity sync error (`recovery_required`, exit 16). Descriptively, neither gstack nor gbrain nor both lifted solved tickets over plain on Opus 5.5 (plain 37.1% at $3.21 vs gstack 34.3% at 1.19x, gbrain 33.8% at 1.24x, both 34.3% at 1.50x) or Gemini 4 Neon (plain 42.4% at $5.49 vs gbrain 43.3% / +0.0 points paired at 1.02x, gstack 40.0% at 1.19x, both 37.3% at 1.41x). [Preregistration](benchmarks/2026-12-always-on-engineer-w3/PREREGISTRATION.md).
  - [2026-12-openclaw-2026-12-10-astra/](benchmarks/2026-12-openclaw-2026-12-10-astra/PREREGISTRATION.md): `openclaw-2026-12-10-astra-refresh-2026-12`, preregistered 2026-12-13 (OpenClaw `2026.12.10`, QM `main@cca4ad07`, Codex `0.165.0`); on GPT-6.3 Astra at reasoning effort high, how do OpenClaw `2026.12.10` and current QM compare with Codex on pass rate, reliability, silent refusals and cost per solved task? The 52 public Terminal-Bench 2.1 tasks at 3 attempts per setup, 468 counted trials, spend stop $900, with the frozen 47-task ordinary-coding slice reported beside all 52. Preregistration only; no counted trial has run.
- budget-ledger.md: the program's spend ledger, one row per lane of paid work (written 2026-10-26 beside this index).
- [canary.md](canary.md): the regression canary: how each new gstack or gbrain stable release is checked against the previous one (tiers, the frozen rule, the alert, cost, pausing it and its limits).
- [comparing-runs.md](comparing-runs.md): how two cells or two runs are compared: the paired, task-clustered estimator, the sign-flip test, Holm, the minimum detectable difference, what "not distinguished at N tasks" means, each comparison script's flags and outputs, and the exact commands every counted run's report names.
- [corrections.md](corrections.md): every correction to a published result, newest first, each pointing at the report that carries it. Moved from the front page on 2026-11-08.
- [cost-projection.md](cost-projection.md): how much a plan will really cost, priced from its own pilot (`scripts/plan-cost.ts`), and the check before a counted launch that refuses past the spend stop, with an unpriced cell, or onto a provider that is out of credit (`scripts/launch-preflight.ts`).
- [decisions.md](decisions.md): the decisions by Garry Tan and the coordinating agent that shaped a counted run, one line each (written 2026-10-26 beside this index).
- [errors.md](errors.md): every error code the runner, proxy and adapters print, what it means, the fix, and where it lives.
- [gbrain-arm.md](gbrain-arm.md): the gbrain arm: what a sidecar per trial runs, the world's `/gbrain` tap, the install ladder, how the arm is wired into the runner and adapters, the smoke evidence, and the status of each gbrain run.
- [gbrain-evals-conventions.md](gbrain-evals-conventions.md): which conventions this repository takes from gbrain-evals as they are, which it adapts, and which it leaves out, with the reason for each.
- [gbrain-older-builds.md](gbrain-older-builds.md): the published gbrain results we are not re-measuring, each with the gbrain build and dates it was measured on, why it is not re-run and the newest measurement of its question.
- [glossary.md](glossary.md): plain meanings for the verdict words (KEEP, FIX-METHOD, CUT-CANDIDATE), the calls on a comparison, the metric names and the run terms, with a table mapping older reports' words to these.
- [grader-audit.md](grader-audit.md): the step every results PR runs before it is ready: a random sample of each arm's failed trials, read by a model from another family, that fails the PR when too many failures are the grader's or the task's fault, and how to clear a false alarm.
- [install-canary.md](install-canary.md): the gbrain install canary: how every gbrain release's install guide is followed in Claude Code, Codex, OpenClaw and Hermes with each harness's own guard on, the verdicts, where results go, the commit status gbrain's stable channel waits for, the error codes and how to run it by hand.
- [connect-trial.md](connect-trial.md): the connect trial: whether the one prompt a product gives people really connects it to Claude Code, Codex, OpenClaw, Muse Code and Grok Build, how it is judged, how to add a product, and when it runs. [connect-by-hand.md](connect-by-hand.md) is the sheet for assistants that are only an app.
- [knowing-doing.md](knowing-doing.md): the clean-room Knowing-Doing Gap Benchmark: paired read-only explanation twins against live execution sandboxes, deterministic world-state grading, 34/49 compatibility matrix, fail-closed restart ledger locks, and zero-Docker `--mock --cap 0` quickstart.
- [methodology.md](methodology.md): the trial contract, the normative copy of the plan's contract section: isolation, metering, grading, termination and grade as separate fields, metrics, budget, artifacts, with its amendments in the changelog.
- [methods.md](methods.md): the fine print behind the README's plain summaries: how to read the numbers (intervals, paired differences, sign-flip tests, Holm, the openings ledger), the complete harness and gbrain comparison text, the complete limits, how every harness runs, the world and the tasks, what paid work costs, and what a results directory holds. Moved word for word from the README on 2026-10-28.
- plans/: the approved plan (v2), its review record, decisions D1 to D10, findings, open tasks and every reviewer file, one folder per plan.
- [private-by-hash.md](private-by-hash.md): the private-by-hash result class. How a run keeps its ledger and usage log private and publishes only their hashes: what its preregistration pins, the results attestation it commits after the run, and the checks in CI and the private lane.
- [publishing-checklist.md](publishing-checklist.md): what was audited before the repository can be made public (`bun scripts/publish-audit.ts`), how to run it again, the merge record, and what the owner still decides.
- [owner-identity.md](owner-identity.md): how an owner-identity trial is scored: the owner, person and unattributed surfaces, the false-owner and owner-recall numbers, the store dump, the facts drain before grading and the pilot audit helper.
- [qm-findings.md](qm-findings.md): product observations about QM v0.1.15 from the source read, the smokes, the inner-harness run and the probe suite, each with its trials and smallest reproduction.
- [rankings.md](rankings.md): the harness rankings: one table per main scoreboard entry and model with more than one cell, ranking harnesses on the same model by cost per solved task with a pass-rate guard on rank 1, plus what we learned about each harness, the gstack and gbrain summary, the words the tables use and the disclosures. `scripts/scoreboard/build.ts` writes each table between `<!-- ranking:... -->` markers; do not edit the tables by hand.
- [receipts-manifest.json](receipts-manifest.json): the machine-readable receipts list, one entry per counted run with its preregistration commits and hashed artifacts (generated 2026-10-26 beside this index).
- [report-v0.1.md](report-v0.1.md): the one-page account of the v0.1 multi-user cell: finding, limits, interests, tables with intervals, taxonomy and spend, with every number copied from a named receipt.
- [report-standard.md](report-standard.md): how every new report is written: the TL;DR block at the top, the metric names, the interval rule, feeding the scoreboard and the reports index, the Next time section every report has, and disclosures last. [report-template.md](report-template.md) is the skeleton to copy.
- [next-time.md](next-time.md): the Next time sections of published runs that have no row in the reports index yet.
- [reports-index.md](reports-index.md): every run folder, one table per grade (frontier, method, appendix), with its question, status, claim check, verdict, a link to its Next time section and what supersedes it. `scripts/scoreboard/build.ts` generates it from [scoreboard/reports.json](scoreboard/reports.json); it holds no result numbers.
- [repo-tasks.md](repo-tasks.md): the repository task format (fix, review, qa and ship tasks graded by hidden checks on the container), its acceptance rules, the gstack-native-v1 set's public dev split and sealed held-out split, and the gstack-delivery-v1 set's public review and ship dev split.
- [scoreboard.md](scoreboard.md): "Which harness should I use?": grouped under three use cases (codegen, personal brain, company brain), with one generated section per task set inside each, a "can't run" line for harness and model pairs that can't run, and each harness and model's pass rate, cost per solved task, cost per trial and median time per trial, the run's preregistered calls, caveats, receipts and disclosures, plus a "Same tasks, other runs" table for later runs on the same task set. `scripts/scoreboard/build.ts` writes it (and the ranking tables in [rankings.md](rankings.md), each between `<!-- ranking:... -->` markers, with a rank computed from the runs' paired cost ratios) from [scoreboard/entries/](scoreboard/entries/matrix-mu-2026-11.json); do not edit it by hand.
- [recommendations.md](recommendations.md): the model, harness and effort level to use now for each job, with a fallback and how sure we are; generated by `scripts/scoreboard/build-recommendations.ts`.
- [new-model.md](new-model.md): what to do when a new model comes out: the one command that fixes the plan, runs it under an approved cap, has it checked by someone else, publishes early numbers and updates them.
- [switching-check.md](switching-check.md): the repeatable check that gstack and gbrain still work, and still help, after a change of model or harness: which existing tools answer each question, how to report the two apart, and how a failure reaches its owner and gets retested.
- [shared-rig.md](shared-rig.md): where the canonical copy of each shared rig part lives (stats kit, price table, metering proxy, per-trial usage, trial bundle, fan-out), for the repositories that vendor them.
- [tasks.md](tasks.md): the multi-user task format: families, the access model, the predicate library, oracles and the mutation contract, task sets (v0.1, v0.2, the generated v0.3 and v0.4 sets, the company-v2, personal-v2, company-v2-l5 and personal-v2x sets, the QM probes) and how a cell selects one.
- [replicate.md](replicate.md): how to check a finding from its trial bundle with `scripts/replicate.ts`: the two free checks (`--reanalyze`, `--estimate-only`), a paid rerun of one cell under a hard `--max-usd` cap, the replication band and its coverage evidence under [replicate/](replicate/band-coverage-m3-heldout-openclaw.json), verdicts, exit codes and limits.
- [trial-bundle.md](trial-bundle.md): the trial-bundle format: one reproducible archive per finding with the run's trial-level data and a digest, what goes in and what is left out by rule, and what `scripts/bundle.ts verify` checks.
- [gstack-laneb.md](gstack-laneb.md): the Lane B bridge: runs the pinned gstack-evals Lane B agent on gstack-native and Terminal-Bench 2 tasks under our metering, leases and Ubicloud lane.
- [gstack-native-format.md](gstack-native-format.md): the gstack-native repo task format the bridge materializes.
- [sandbox-hygiene.md](sandbox-hygiene.md): automated coding-sandbox leak-hygiene preflight (zero post-cutoff git history/tags/reflogs/objects, pinned UTC clock, outbound internet kill) and repository sanitizer.
- [lane-matrix.md](lane-matrix.md): Regression (>=95%) vs Capability (40-70%) lane classification, exact combinatorial `pass^3` consistency alongside `pass@1`, per-slice capability x cost x latency matrix, and CI regression alarms.
- [scripts/eval-rigor/README.md](../scripts/eval-rigor/README.md): keyless eval-rigor preflight tools: planted-broken gate `selftest`, A/A noise-floor preflight against preregistered MDD, and immutable grader/harness SHA-256 locks for autonomous hill-climbing loops.
- [token-waterfall/README.md](token-waterfall/README.md): the token waterfall: where a harness's money goes, split by billing class and by content section, the avoidable-looking patterns the miner counts, and the scripts that build it.
- [tool-discipline/](tool-discipline/README.md): free mining over committed receipts of invented tools, bad arguments, wrong names, broken helper calls and skipped gstack skill starts, with the hand-check rules, the labellers' agreement and what each harness replies to a bad call ([replies.md](tool-discipline/replies.md)).
- [ubicloud.md](ubicloud.md): the Ubicloud shard lane: the scripts that put one shard per VM, how a run fans out and comes back, the check lane, costs and limits.
- [verify.md](verify.md): `bun run verify`, which rebuilds every published run's analysis files from its committed receipts and fails when a published value differs: what it checks and does not check, how to read its output, the per-run recipes under `scripts/verify/runs/`, and how it keeps keys and receipts safe.

## Changelog

### 2026-12-22: recommendations.md added

The index now lists the page that says what to use for each job.

### 2026-12-22: new-model.md added

The index now lists the path a new model takes from announcement to published result.

### 2026-12-22: switching-check.md added

The index now lists the repeatable check for gstack and gbrain after a model or harness change, because the mission names it.

### 2026-12-22: corrections/2026-12-22 added

Added [corrections/2026-12-22](corrections/2026-12-22/README.md) and updated the benchmark lines above. Why: five studies counted tries that ran out of time as passes against their own plans, and the Wave 3 always-on engineer report gave the wrong cause for its archive failures.

### 2026-12-20: xhandoff.md listed

Added the index entry for [xhandoff.md](xhandoff.md), covering the `XHANDOFF-01` cross-harness continuity world, zero-LLM receipt grader, negative controls, Turn-1 push-envelope adapter wiring, and cumulative metered budget gate.

### 2026-12-18: warp-orchestration.md listed

Added [warp-orchestration.md](warp-orchestration.md) to the Pages index. Why: the offline orchestration topology harness guide, synthetic context-format comparison, and priced paid-expansion tables are new on this branch and belong in the directory index.

### 2026-12-16: knowing-doing.md listed

Added [knowing-doing.md](knowing-doing.md) to the Pages index. Why: the Knowing-Doing Gap Benchmark guide is new on this branch and belongs in the directory index.

### 2026-12-16: Research Journal hub linked

Added [research-journal/README.md](research-journal/README.md) to both Start here and Pages. Why: the public Research Journal hub, 10-section template, 16 dated synthesis notes, and four browse views are new on this branch and need a front-door entry from the docs index.

### 2026-12-13: openclaw-2026-12-10-astra-refresh-2026-12 listed

The benchmarks list gains a line for `2026-12-openclaw-2026-12-10-astra/`, linking its preregistration and saying that no counted trial has run. Why: the preregistration folder is new on this branch.

### 2026-12-11: always-on-engineer-w3-2026-12 half-way look reported

The benchmarks list updates `2026-12-always-on-engineer-w3/` to link its 6-window half-way look report (stopped at Half 1, FIX-METHOD). Why: Half 1 results and private raw archive are published on this branch.

### 2026-12-10: always-on-engineer-w3-2026-12 listed

The benchmarks list gains a line for `2026-12-always-on-engineer-w3/`, linking its preregistration and pilot receipts. Why: the Wave 3 preregistration folder is new on this branch.

### 2026-12-09: rankings.md listed

The Start here list and the pages list gain a line for rankings.md, and the README and scoreboard.md lines now point at it for the ranking tables. Why: the generated ranking tables moved from the README to docs/rankings.md.

### 2026-12-08: always-on-engineer-w2-2026-12 reported

The benchmarks list now links always-on-engineer-w2-2026-12's report and summarizes the 6-window half-way look descriptive results (stopped at Half 1, FIX-METHOD). Why: its results are published.

### 2026-12-07: always-on-engineer-w2-2026-12 listed

The benchmarks list gains a line for `2026-12-always-on-engineer-w2/`, linking its preregistration and pilot receipts. Why: the preregistration folder is new on this branch.

### 2026-12-06: owner-identity-b2-2026-12 reported

The benchmarks list now links owner-identity-b2-2026-12's report and summarizes the sealed bank 2 confirmatory results at gbrain v0.60.809.0 and QM main@bb78521e. Why: its results are published.

### 2026-12-05: always-on-week-qm-2026-12 reported

The benchmarks list now links always-on-week-qm-2026-12's report and summarizes the counted QM main@bb78521e results. Why: its results are published.

### 2026-12-05: review-proven-bugs-2026-12 reported

The benchmarks list now links review-proven-bugs-2026-12's report and summarizes its outcomes. Why: its results are published.

### 2026-12-04: context-folding-2026-12 reported

The benchmarks list now links context-folding-2026-12's report and summarizes its outcomes. Why: its results are published.

### 2026-12-04: always-on-engineer-2026-12 half-way look reported

The benchmarks list now links always-on-engineer-2026-12's report and summarizes the stopped 15-window half-way look (FIX-METHOD). Why: its half-way look results are published.

### 2026-12-02: return-to-project-2026-12 reported

The benchmarks list now links return-to-project-2026-12's report and summarizes its outcomes. Why: its results are published.

### 2026-12-02: owner-identity-2026-11 listed

The benchmarks list gains a line for owner-identity-2026-11, linking its report. Why: its results are published.

### 2026-12-01: always-on-engineer-2026-12 listed

The benchmarks list gains a line for `2026-12-always-on-engineer/`, linking its preregistration and pilot summary. Why: the preregistration folder is new on this branch.

### 2026-11-19: owner-identity.md listed

The pages list gains a line for owner-identity.md, the page for the owner-identity grader, store dump and facts drain. Why: the page is new on this branch.

### 2026-11-25: review-real-bugs line gives the third-model check

The review-real-bugs-2026-11 line keeps its published stage 1 KEEP and adds the 2026-11-25 correction: the KEEP is recall only. Why: the code-reading re-judge agreed with Gemini 4 Neon's blind labels at kappa 0.37, under the 0.6 bar, so its false-blocker numbers are descriptive ([correction](corrections/2026-11-25/README.md)).

### 2026-11-23: fable-diagnosis line gives the stronger-test re-grade

The fable-diagnosis-2026-11 line keeps its published numbers and adds the 2026-11-23 correction's: +7.9 points instead of +6.5, and $25.81 per extra solve instead of $31.34. Why: stronger tests rejected 11 of the 280 recorded passes whose replay reproduced, 7 of them Opus 5.5's ([correction](corrections/2026-11-23/README.md)).

### 2026-11-22: gbrain-access-leaks-2026-11 listed; tasks line names personal-v2x (internal-task)

The full list gains the gbrain-access-leaks-2026-11 preregistration, and the tasks.md line also names the personal-v2x set. Why: the run's folder was missing from the list, and docs/tasks.md gained the personal-v2x set for the same eval.

### 2026-11-21: tasks line names company-v2-l5 (internal-task)

The tasks.md line now names the company-v2-l5 set. Why: docs/tasks.md gained it for the gbrain access-leak eval.

### 2026-11-21: gbrain-older-builds.md listed

The pages list gains gbrain-older-builds.md. Why: it is the one place that labels each older gbrain result with its build.

### 2026-11-19: Next time section

The report-standard.md line names the required Next time section, the reports-index.md line says each row links it, and the pages list gains next-time.md, which links the sections of runs with no index row yet. Why: every report now ends with what we'd change if we ran it again and ideas to improve the eval, and published reports were backfilled.

### 2026-11-15: particle-swap-2026-11 reported

The particle-swap line now links the report and gives the result, in place of "Preregistration only, no results in the tree yet". Why: the runs are complete and the report is in the tree.

### 2026-11-15: fable-diagnosis-2026-11 listed and reported

The benchmarks list gains a line for the Fable diagnosis run, linking its report and giving the result. Why: the run is complete and its report is in the tree; the preregistration had merged without a line here.

### 2026-11-14: shared-bot-scope-2026-11 listed and reported

The benchmarks list gains a line for the shared-bot scope run, linking its report and giving the result. Why: its preregistration merged without a line here, and the run is now complete.

### 2026-11-13: skill-resolver-2026-11 listed and reported

The benchmarks list gains a line for the skill resolver run, linking its report and giving the result. Why: the run is complete and its report is in the tree; the preregistration had merged without a line here.

### 2026-11-12: fable-5-2-coding-cc322-2026-11 reported

The fable-5-2-coding-cc322 line now links the report and gives the result, in place of "Preregistration only; no trial has run". Why: the run is complete and its report is in the tree.

### 2026-11-12: fable-5-2-coding-cc322-2026-11 listed

The benchmarks list gains a line for the Fable 5.2 rerun on Claude Code 2.1.322, saying that no trial has run. Why: the folder is new on this branch.

### 2026-11-11: particle-swap-2026-11 listed

The benchmarks list gains a line for the particle-1 against frontier preregistration and its Amendment 1, saying that no result is in the tree yet. Why: the folder is new on this branch.

### 2026-11-11: tasks line names company-v2 and personal-v2

The tasks.md line now names the company-v2 and personal-v2 sets among the task sets it covers. Why: docs/tasks.md gained both sets on this branch.

### 2026-11-09: repo-tasks.md line names the gstack-delivery-v1 set (internal-task)

The repo-tasks.md line now names the gstack-delivery-v1 set beside gstack-native-v1. Why: repo-tasks.md gained a section on that set on this branch.

### 2026-11-09: gstack-delivery-2026-11 listed (internal-task)

The benchmarks list gains a line for the gstack delivery preregistration, saying that no trial has run. Why: the folder is new on this branch.

### 2026-11-09: scoreboard line names the use-case grouping

The scoreboard.md line now says the page groups task sets under three use cases and carries a "can't run" line. Why: entries gained a required `use_case` and an optional `cant_run` list, so codegen, personal-brain and company-brain results sit under their own headings.

### 2026-11-09: gstack-skill-ablation-2026-11 listed (internal-task)

The benchmarks list gains a line for the gstack skill ablation preregistration, saying that no trial has run. Why: the folder is new on this branch.

### 2026-11-09: grader-audit.md listed

The pages list gains a line for grader-audit.md, the page for the new grader audit step. Why: the page is new on this branch.

### 2026-11-09: scoreboard line names the README ranking tables

The scoreboard.md line now says `scripts/scoreboard/build.ts` writes the README's ranking tables, with a computed rank. Why: the README's tables were hand-written with every rank set to 1, and they are now generated from each run's paired cost ratios.

### 2026-11-09: verify.md listed

A line for the new verify.md page, which explains `bun run verify`. Why: the page is new on this branch.

### 2026-11-10: fable-5-2-coding-2026-11 reported (internal-task)

The fable-5-2-coding line now links the report and the finding, names amendment 3 and gives the result, in place of "Preregistration only, no results in the tree yet". Why: the run is complete and its report is in the tree.

### 2026-11-09: a "Start here" list for newcomers

The page opens with six pages to read first, explains "receipt" in plain words, and says the internal ids in older records can be ignored. Why: Garry asked that the README and the pages it sends readers to make sense to someone who has used Claude Code a few times.

### 2026-11-09: failure-mining-2026-11 results

The failure-mining line now gives the result and links the report, and says that only the 1,998 trials with transcripts were labelled (it said each of the 2,088 failures would be). Why: the results land in this pull request.

### 2026-11-09: fable-5-2-coding-2026-11 listed (internal-task)

The benchmarks list gains a line for the Fable 5.2 coding preregistration, saying that no result is in the tree yet and that its folder holds four Harbor plan files instead of a `prereg.json`. Why: the folder is new on this branch.

### 2026-11-08: qm-s1-edition-2026-11 reported

The qm-s1-edition line now links its report and gives its result, in place of "Preregistration only, no results yet". It also gives the design as it ran (24 review tasks at 18 tries and 48 forced trials, since the plan tasks left before the main stage; the report's Deviation 1), and drops the cap figure. Why: the run is complete and its report is in the tree.

### 2026-11-09: failure-mining-2026-11 listed (internal-task)

The benchmarks list gains a line for the failure-mining preregistration, saying that no label has been paid for and no result exists yet. Why: the folder is new on this branch.

### 2026-11-08: private-by-hash.md listed

A line for the new private-by-hash.md page, which explains the result class for runs whose billing artifacts stay private.

### 2026-11-08: scoreboard line says the README block is optional

The scoreboard.md line now says `scripts/scoreboard/build.ts` writes a README scoreboard block only when the README has the markers. Why: the README is now the public copy's README, with hand-written harness rankings and no markers, and the generator leaves a README without markers as it is.

### 2026-11-08: corrections page listed

The pages list gains a line for corrections.md. Why: the README rewrite for newcomers moved the corrections list off the front page into its own page.

### 2026-11-08: scoreboard line names the other-runs table (internal-task)

The scoreboard.md line now says the page has one section per task set and a "Same tasks, other runs" table. Why: the generator gained that table on this branch, so "one generated table per task set" no longer described the page.

### 2026-11-07: glossary, report standard and reports index listed (internal-task)

The pages list gains lines for glossary.md, report-standard.md with its template, and the generated reports-index.md. Why: the pages are new on this branch.

### 2026-11-07: prompt-archaeology-joint results listed (internal-task)

The prompt-archaeology-joint line now links its report and states the result. Why: the results land on this branch.

### 2026-11-07: scoreboard page listed (internal-task)

The pages list gains a line for scoreboard.md, the generated "Which harness should I use?" page. Why: the page is new on this branch.

### 2026-11-07: h10-instruction-placement-2026-11 reported

The H10 line now gives its amendment and result, in place of "Preregistration only, no results yet". Why: the run is complete and its report is in the tree.

### 2026-11-07: harness-zero-h2h-2026-11 reported (internal-task)

The harness-zero-h2h line now links the report and gives its result, in place of "Preregistration only, no results yet". Why: the run is complete and its report is in the tree.

### 2026-11-07: waterfall-frontier-2026-11 reported (internal-task)

The waterfall-frontier line now gives its result, in place of "Preregistration only, no results directory". Why: the run is complete and its report is in the tree.

### 2026-11-07: h10-instruction-placement-2026-11 listed (internal-task)

The benchmarks list gains a line for the H10 instruction-placement preregistration, saying that no trial has run and that both conditional blocks dropped. Why: the folder is new on this branch.

### 2026-11-06: prompt-archaeology-joint preregistration listed (internal-task)

The benchmarks list gains the 2026-11-06-prompt-archaeology-joint folder, preregistration only, with both of its run ids. Why: the folder is new on this branch.

### 2026-11-06: harness-zero-h2h-2026-11 listed (internal-task)

The benchmarks list gains a line for the Harness Zero Phase D preregistration, saying that no trial has run. Why: the folder is new on this branch.

### 2026-11-06: waterfall-frontier-2026-11 listed (internal-task)

Added the line for the frontier token waterfall preregistration, preregistration only. Why: the index says one line per run folder, and the folder is new in this pull request.

### 2026-11-06: the v0.4 preregistrations listed (internal-task)

The benchmarks list gains a line for each of the six v0.4 folders, calibration rounds 1 to 4, the frozen-dev read and the transfer check, preregistration only. Why: #225 merged the folders without index lines, and internal-task accepted that as a named risk for the next v0.4 pull request.

### 2026-11-05: harness-zero-select-2026-11 reported (internal-task)

The harness-zero-select line now links the report and gives its result, in place of "Preregistration only, no results yet". Why: the run is complete and its report is in the tree.

### 2026-11-05: replicate-validation-2026-11 reported (internal-task)

Added the line for the replicate-validation run, linking its report. Why: the run is complete and its report is in the tree, and #283 merged its preregistration without an index line.

### 2026-11-05: matrix-mu-2026-11 reported (internal-task)

The matrix-mu line now links the report and gives its result, in place of "No trial has run". Why: the run is complete and its report is in the tree.

### 2026-11-04: replicate.md listed (internal-task)

Added the line for the new page on checking a finding with `scripts/replicate.ts`, with its band coverage evidence under `replicate/`. Why: the index says one line per page, and the page is new on this branch.

### 2026-11-05: harness-zero-select-2026-11 listed (internal-task)

The benchmarks list gains a line for the Harness Zero Phase C preregistration, with a link to its loop file, saying that no trial has run. Why: the folder is new on this branch.

### 2026-11-04: qm-c4-told-live-2026-11 and qm-s1-gstack-probe-2026-11 reported (internal-task)

Both benchmarks lines now link the reports instead of the preregistrations and give each run's spend, headline result and Why null? verdict. Why: both runs finished, and their results and reports are in this change.

### 2026-11-03: attack/fence-matrix.md listed (internal-task)

Added the line for the gbrain fence matrix page, which lands without the memory-poisoning eval it was built for.

### 2026-11-04: matrix-mu-2026-11 listed (internal-task)

The benchmarks list gains a line for the harness x model matrix preregistration, saying that no trial has run and that the Particle-1 row left the run. Why: the folder is new on this branch.

### 2026-11-04: prompt-archaeology-2026-11 reported (internal-task)

The prompt-archaeology line now links the report and gives its result, in place of "Preregistration only, no results yet". Why: the run is complete and its report is in the tree.

### 2026-11-04: qm-c4-told-live-2026-11 and qm-s1-gstack-probe-2026-11 frozen (internal-task)

Both benchmarks lines now say the preregistration froze on 2026-11-04 on main after #254 (`dcbf03e0`), and the S1 line names gate 6's pre-launch check. Why: every freeze gate closed, and the freeze-gate receipts moved to each folder's `gates/`.

### 2026-11-03: qm-c4-told-live-2026-11 and qm-s1-gstack-probe-2026-11 listed (internal-task)

The benchmarks list gains a line for each of the two QM M1 draft preregistrations, saying that neither is frozen yet and that the S1 folder holds `design.json` instead of a `prereg.json`. Why: both folders are new on this branch.

### 2026-11-04: plain names for internal roles

Mentions of the project's coordinating agent, its private drive and its agent threads now use those plain names instead of internal role names. No number, link or claim changes. Why: the page is published, and the public export blocks internal role names in prose.

### 2026-11-03: installer-cc-codex-acl-2026-11 reported (internal-task)

The benchmarks list gains a line for the access-rules rerun of the Claude Code and Codex installer rung, and the first run's line no longer says the rerun waits on #229. Why: the rerun is complete and its report is in the tree.

### 2026-11-03: gates938-phase3 reported (internal-task)

The benchmarks list gains the investigate-gate folder and its report, and the folder description says it has no preregistration in this repository. Why: the folder is new on this branch.

### 2026-11-02: installer-cc-codex-2026-11 reported

The benchmarks list gains a line for the Claude Code and Codex installer rung and its report. Why: the run is complete and its report is in the tree.

### 2026-11-02: qm-brain-native-2026-11 listed

The benchmarks list gains a line for the qm-brain-native design preregistration, saying that its folder holds `design.json` instead of a `prereg.json` until the pilot cells exist. Why: the folder is new on this branch.

### 2026-11-02: prompt-archaeology-2026-11 listed

The benchmarks list gains the prompt-archaeology folder, preregistration only. Why: the folder is new on this branch.

### 2026-11-02: tool-discipline-start-hermes-r2-2026-11 reported

The start-hook panel's line now links the Hermes rerun's report and gives its outcome. Why: the run is complete and its report is in the tree.

### 2026-11-02: Opus 5.5 follow-rate checks listed

The benchmarks list gains a line for the three uncounted Opus 5.5 follow-rate checks and their report, and the folder description says that this one folder has no preregistration. Why: the folder is new on this branch.

### 2026-11-01: tool-discipline-start-hermes-r2-2026-11 listed

The start-hook panel's line also names the Hermes rerun's preregistration, which sits in the same folder. Why: the preregistration is new on this branch.

### 2026-11-01: tasks.md names the v0.4 set (internal-task)

The tasks.md line lists task set v0.4 among the sets that page describes. Why: tasks.md gains the v0.4 set on this branch.

### 2026-11-01: tool-discipline-start-2026-11 reported

The start-hook panel's line now links its report and gives the outcome. Why: the run is complete and its report is in the tree.

### 2026-11-01: tool-discipline-start-2026-11 listed

The benchmarks list gains the start-hook panel's folder, preregistration only. Why: the folder is new on this branch.

### 2026-10-31: tool-discipline/ listed

Added the line for the new tool-discipline pages. Why: the index says one line per page, and the pages were new.

### 2026-10-31: token-waterfall/README.md listed

Added the line for the new token waterfall page. Why: the index says one line per page, and the page was new.

### 2026-10-29: repo-tasks.md listed

Added the line for the new repository task format page (harness-evals v0.0.39).

### 2026-10-29: tasks.md names the v0.3 set

harness-evals v0.0.32. The tasks.md line lists task set v0.3 among the sets that page describes.

### 2026-10-28: methods.md listed

harness-evals v0.0.29. The index gains a line for [methods.md](methods.md), the page that has held the README's fine print since the 2026-10-28 README rewrite. Why: the index says one line per page, and the page was new.

### 2026-10-27: gbrain-memory-2026-10 recall re-reading

harness-evals v0.0.16. The memory run's line also points at `recall-rereading/`, the labelled re-reading of its receipts that this release adds.

### 2026-10-27: gbrain-memory-2026-10 counted

harness-evals v0.0.14. The memory run's line points at its report instead of its preregistration.

### 2026-10-26: first version

harness-evals v0.0.12. The index did not exist before; pages were reachable only from the repository README's table. Written with [comparing-runs.md](comparing-runs.md) in the same change, beside the budget ledger, decisions page and receipts manifest, which the same lane added that day.
