# Research Journal: Browse by Research Question

[Journal Hub](README.md) · [By Date](by-date.md) · [By Exact Model](by-model.md) · [By Harness & Version](by-harness.md) · [By Research Question](by-question.md) · [Note Template](TEMPLATE.md)

> **Sister Research Journal:** This journal covers **agent harnesses, models, memory, context,**
> **and add-ons (model held fixed)** in `garrytan/g-harness-evals`. For **workflow skills,**
> **code-review prompts, and skill ablations**, see the [garrytan/gstack-evals Research Journal](https://github.com/garrytan/gstack-evals/blob/main/docs/research-journal/README.md)
> ([README overview](https://github.com/garrytan/gstack-evals#research-journal)). Cross-repo themes
> are linked here only after public results are frozen and published.

Start from the engineering or research question you are trying to answer. Every theme links directly to its plain-English journal notes, underlying benchmark folders, and verified outcomes.

## Stop-gates & layered harnesses

**Core question:** Does adding a stop-gate observer or stacking notes, review, and folding onto plain Pi improve coding solve rate or cost per solve?

**Canonical journal notes:**

- [2026-12-14: Standalone cross-family stop-gate reversed its 18-task promise on 52 tasks](2026-12-14-opus-stop-gate-52.md) (KEEP plain Pi 1.5.0 (scoped to this standalone prose observer))
- [2026-12-13: Adding notes, review, and folding onto Pi 1.5.0 cost 51% more per solve on Opus without lifting solves](2026-12-13-ideal-harness-v2.md) (KEEP plain Pi 1.5.0 on Opus 5.5 and Gemini 4 Neon)

**All benchmark folders in this theme (2):**

| Date | Study folder | Status | Outcome / verdict |
|---|---|---|---|
| 2026-12-14 | [2026-12-opus-stop-gate-52](../benchmarks/2026-12-opus-stop-gate-52/report.md) | reported | KEEP (baseline) |
| 2026-12-13 | [2026-12-ideal-harness-v2](../benchmarks/2026-12-ideal-harness-v2/report.md) | reported | KEEP (plain Pi 1.5.0 baseline) |

## Orchestration & simplification

**Core question:** Can a deterministic Python reconciler safely replace model-driven multi-step orchestration to cut cost and latency?

**Canonical journal notes:**

- [2026-12-14: Replacing model-driven orchestration cut cost 32% to 57%, yet 0/3 models cleared adoption gates](2026-12-14-simplify-278121.md) (KEEP existing orchestration (0/3 models cleared gates))

**All benchmark folders in this theme (1):**

| Date | Study folder | Status | Outcome / verdict |
|---|---|---|---|
| 2026-12-14 | [2026-12-simplify-278121](../benchmarks/2026-12-simplify-278121/report.md) | reported | KEEP (baseline) |

## Plain harness scoreboards & cost

**Core question:** Holding the model and tasks fixed, which plain harness delivers the best paired cost per solved task without losing pass rate?

**Canonical journal notes:**

- [2026-12-13: OpenClaw 2026.12.10 fixed its memory crashes on GPT-6.3 Astra, while Codex silent refusals jumped in 34 hours](2026-12-13-openclaw-2026-12-10-astra.md) (Codex advice withdrawn 2026-12-23. First published as KEEP Codex 0.165.0 (OpenClaw 2026.12.10 and QM close behind))
- [2026-12-12: On GPT-6.3 Astra, Codex led 4 third-party harnesses, driven largely by silent HTTP 200 refusals outside Codex](2026-12-12-gpt-6.3-astra-scoreboard.md) (Codex ran on fallback settings (corrected 2026-12-23). Codex 0.165.0: 87.8% at $0.76/solve (tied Pi at 1.00x cost; +10.9 to +14.7 pp over Pi/Hermes/OpenClaw; refreshed 2026-12-13; see docs/rankings.md))
- [2026-12-08: On Gemini 4 Neon, Pi 1.5.0 cut cost per solve 21% below Gemini CLI at comparable pass rate](2026-12-08-gemini-neon-scoreboard.md) (Pi 1.5.0: $1.16/solve (0.79x [0.71x, 0.89x] vs Gemini CLI) at 74.0% pass rate (see docs/rankings.md))
- [2026-11-07: With the model held fixed, plain harnesses separated far more on cost per solve (up to 2.2x) than on pass rate](2026-11-07-frontier-harness.md) (5/6 third-party setups within 15 pp; prompt-cache writes drove cost gaps)

**All benchmark folders in this theme (13):**

| Date | Study folder | Status | Outcome / verdict |
|---|---|---|---|
| 2026-12-13 | [2026-12-openclaw-2026-12-10-astra](../benchmarks/2026-12-openclaw-2026-12-10-astra/report.md) | reported | Codex advice withdrawn 2026-12-23. First published as KEEP (Codex 0.165.0; OpenClaw 2026.12.10 & QM refreshed) |
| 2026-12-12 | [2026-12-gpt-6.3-astra-scoreboard](../benchmarks/2026-12-gpt-6.3-astra-scoreboard/report.md) | reported | Scoreboard (Codex 87.8%, $0.76/solve [1.00x vs Pi], on fallback settings; refreshed 2026-12-13) |
| 2026-12-08 | [2026-12-gemini-neon-scoreboard](../benchmarks/2026-12-gemini-neon-scoreboard/report.md) | reported | Scoreboard (Pi 1.5.0 $1.16/solve [0.79x vs Gemini CLI], 74.0% pass) |
| 2026-11-25 | [2026-11-07-frontier-harness](../benchmarks/2026-11-07-frontier-harness/report.md) | reported | FIX-METHOD |
| 2026-11-07 | [2026-11-01-waterfall-frontier](../benchmarks/2026-11-01-waterfall-frontier/report.md) | reported | KEEP (method, dev; CC & Codex cheaper than OpenClaw) |
| 2026-11-05 | [2026-11-04-matrix-mu](../benchmarks/2026-11-04-matrix-mu/report.md) | reported | FIX-METHOD |
| 2026-11-03 | [2026-10-30-host-harness-pilot](../benchmarks/2026-10-30-host-harness-pilot/report.md) | reported | Appendix pilot (Haiku/Luna 4-harness baseline) |
| 2026-11-03 | [2026-10-25-qm-probes-qp07](../benchmarks/2026-10-25-qm-probes-qp07/report.md) | reported | Appendix probe (QM QP-07 Haiku) |
| 2026-11-03 | [2026-10-25-qm-probes](../benchmarks/2026-10-25-qm-probes/report.md) | reported | Appendix probe (QM/Hermes/OpenClaw Haiku probes) |
| 2026-11-03 | [2026-10-25-qm-inner-harness](../benchmarks/2026-10-25-qm-inner-harness/report.md) | reported | Appendix probe (QM inner-harness Haiku) |
| 2026-11-03 | [2026-10-24-m3-sensitivity-haiku](../benchmarks/2026-10-24-m3-sensitivity-haiku/report.md) | reported | Appendix run (Haiku sensitivity on v0.1 held-out) |
| 2026-11-03 | [2026-10-24-m3-heldout](../benchmarks/2026-10-24-m3-heldout/report.md) | reported | Appendix run (Sonnet v0.1 held-out baseline) |
| 2026-11-03 | [2026-10-23-m2-pilot](../benchmarks/2026-10-23-m2-pilot/report.md) | reported | Method pilot (Sonnet M2 dev pilot) |

## Memory, notes & owner attribution

**Core question:** What memory architecture works best across returning projects, multi-conversation weeks, and owner-identity attribution?

**Canonical journal notes:**

- [2026-12-14: Curated LESSONS.md beat keyword search and structured episode storage on solve rate and cost](2026-12-14-execution-memory.md) (FIX-METHOD on gbrain-candidate; default to curated LESSONS.md)
- [2026-12-06: Plain project notes and a 9-line owner card beat stacked add-ons on returning work](2026-12-06-owner-identity-and-return-memory.md) (KEEP plain notes & owner card; FIX-METHOD on standalone importer & stacked add-ons)

**All benchmark folders in this theme (23):**

| Date | Study folder | Status | Outcome / verdict |
|---|---|---|---|
| 2026-12-14 | [2026-12-execution-memory](../benchmarks/2026-12-execution-memory/report.md) | reported | FIX-METHOD |
| 2026-12-11 | [2026-12-always-on-engineer-w3](../benchmarks/2026-12-always-on-engineer-w3/report.md) | reported | FIX-METHOD |
| 2026-12-08 | [2026-12-always-on-engineer-w2](../benchmarks/2026-12-always-on-engineer-w2/report.md) | reported | FIX-METHOD |
| 2026-12-07 | [2026-12-05-always-on-week-qm](../benchmarks/2026-12-05-always-on-week-qm/report.md) | reported | Descriptive (+14.2 pp QM memory fix over prior shipped QM) |
| 2026-12-06 | [2026-12-06-owner-identity-b2](../benchmarks/2026-12-06-owner-identity-b2/report.md) | reported | CUT-CANDIDATE |
| 2026-12-04 | [2026-12-always-on-engineer](../benchmarks/2026-12-always-on-engineer/report.md) | reported | FIX-METHOD |
| 2026-12-03 | [2026-12-return-to-project](../benchmarks/2026-12-return-to-project/report.md) | reported | FIX-METHOD |
| 2026-12-02 | [2026-11-21-owner-identity](../benchmarks/2026-11-21-owner-identity/report.md) | reported | CUT-CANDIDATE |
| 2026-11-28 | [2026-12-c2-standing-rules](../benchmarks/2026-12-c2-standing-rules/report.md) | reported | Non-adoption (gain below bar; rules.session_start stays opt-in) |
| 2026-11-27 | [2026-11-24-gbrain-first-wow](../benchmarks/2026-11-24-gbrain-first-wow/report.md) | reported | CUT-CANDIDATE |
| 2026-11-24 | [2026-11-22-always-on-week](../benchmarks/2026-11-22-always-on-week/report.md) | reported | Positive descriptive (gbrain live 94/120 vs files; QM shipped 3/120) |
| 2026-11-22 | [2026-11-17-gbrain-install](../benchmarks/2026-11-17-gbrain-install/results/README.md) | reported | Descriptive (scorer fixed; OpenClaw & CC improved) |
| 2026-11-06 | [2026-11-03-qm-c4-told-live](../benchmarks/2026-11-03-qm-c4-told-live/report.md) | reported | FIX-METHOD |
| 2026-11-03 | [2026-11-02-qm-brain-native](../benchmarks/2026-11-02-qm-brain-native/PREREGISTRATION.md) | prereg-only (design) | Design prereg only (no counted results) |
| 2026-11-03 | [2026-10-29-v03-installer-dev](../benchmarks/2026-10-29-v03-installer-dev/report.md) | reported | Method pilot (v0.3 dev Haiku installer check) |
| 2026-11-03 | [2026-10-28-gbrain-memory-fix-b](../benchmarks/2026-10-28-gbrain-memory-fix-b/report.md) | reported | Appendix run (Haiku/Sonnet gbrain memory fix rerun) |
| 2026-11-03 | [2026-10-26-gbrain-memory](../benchmarks/2026-10-26-gbrain-memory/report.md) | reported | Appendix run (Haiku/Sonnet gbrain memory baseline) |
| 2026-11-03 | [2026-10-25-gbrain-verbs](../benchmarks/2026-10-25-gbrain-verbs/report.md) | reported | Appendix run (Haiku verbs-told; dev reuse noted 2026-10-28) |
| 2026-11-03 | [2026-10-25-gbrain-ladder](../benchmarks/2026-10-25-gbrain-ladder/report.md) | reported | Appendix run (Haiku gbrain install ladder) |
| 2026-11-03 | [2026-10-25-gbrain-installer-hook](../benchmarks/2026-10-25-gbrain-installer-hook/report.md) | reported | Appendix run (Haiku installer hook; dev reuse noted 2026-10-28) |
| 2026-11-03 | [2026-10-25-gbrain-installer](../benchmarks/2026-10-25-gbrain-installer/report.md) | reported | Appendix run (Haiku installer baseline) |
| 2026-11-03 | [2026-10-24-gbrain-arm](../benchmarks/2026-10-24-gbrain-arm/report.md) | reported | Appendix run (Haiku/Sonnet gbrain baseline) |
| 2026-10-28 | [2026-10-27-gbrain-memory-fix](../benchmarks/2026-10-27-gbrain-memory-fix/PREREGISTRATION.md) | prereg-only (superseded) | Superseded prereg (replaced by fix-b; no report) |

## Shared memory security & access control

**Core question:** How do we stop cross-member leaks in shared agent memory without sacrificing recall?

**Canonical journal notes:**

- [2026-11-09: Access control belongs in the tool, not the prompt (0/330 leaks with reader labels and per-person keys)](2026-11-09-gbrain-access-leaks.md) (KEEP tool-enforced reader labels + per-person keys; CUT-CANDIDATE for unscoped shared tokens)

**All benchmark folders in this theme (7):**

| Date | Study folder | Status | Outcome / verdict |
|---|---|---|---|
| 2026-11-26 | [2026-11-09-gbrain-access-leaks](../benchmarks/2026-11-09-gbrain-access-leaks/report.md) | reported | KEEP (tool-enforced rules; 3/600 [0.5%] leaks vs 2/600 [0.3%] no-brain on v0.60.764.0, no measurable increase) |
| 2026-11-25 | [2026-11-09-failure-mining](../benchmarks/2026-11-09-failure-mining/report.md) | reported | CUT-CANDIDATE |
| 2026-11-23 | [2026-11-21-shared-brain-access](../benchmarks/2026-11-21-shared-brain-access/report.md) | reported | KEEP (refusal & reader labels + per-person keys on v0.60.761.0) |
| 2026-11-15 | [2026-11-14-shared-bot-scope](../benchmarks/2026-11-14-shared-bot-scope/report.md) | reported | KEEP (refusal fix cut leaks without costing answers) |
| 2026-11-04 | [2026-11-01-installer-cc-codex](../benchmarks/2026-11-01-installer-cc-codex/report.md) | reported | FIX-METHOD |
| 2026-11-03 | [2026-10-25-gbrain-scoped](../benchmarks/2026-10-25-gbrain-scoped/report.md) | reported | Appendix run (Haiku scoped brain; dev reuse noted 2026-10-28) |
| 2026-11-03 | [2026-10-25-company-brain](../benchmarks/2026-10-25-company-brain/report.md) | reported | Appendix run (Haiku company-brain scope isolation) |

## Rules, skills & MCPs at scale

**Core question:** How far do rules files (to 160 KB), skill catalogs (to 1,500), and MCP tool lists (to 300) scale before agents fail, and why?

**Canonical journal notes:**

- [2026-11-30: Frontier models follow 97.5% of delivered rules and pick accurately up to 300 MCPs, but skills degrade past 100](2026-11-30-rules-skills-and-mcp-at-scale.md) (KEEP in-window rule placement & deferred MCP search; FIX-METHOD on skill resolver gate)

**All benchmark folders in this theme (7):**

| Date | Study folder | Status | Outcome / verdict |
|---|---|---|---|
| 2026-11-30 | [2026-11-mcp-at-scale](../benchmarks/2026-11-mcp-at-scale/report.md) | reported | KEEP (baseline) |
| 2026-11-29 | [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) | reported | FIX-METHOD |
| 2026-11-28 | [2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md) | reported | Null (no pass-rate drop; truncation drives missed rules) |
| 2026-11-25 | [2026-11-08-skill-resolver](../benchmarks/2026-11-08-skill-resolver/report.md) | reported | KEEP (adoption) |
| 2026-11-24 | [2026-11-20-h10-rule-placement-rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md) | reported | CUT-CANDIDATE |
| 2026-11-08 | [2026-11-07-h10-instruction-placement](../benchmarks/2026-11-07-h10-instruction-placement/report.md) | reported | CUT-CANDIDATE |
| 2026-11-03 | [2026-10-31-anatomy-instruction-route](../benchmarks/2026-10-31-anatomy-instruction-route/report.md) | reported | Method appendix (Haiku instruction-route sensitivity) |

## Context management & prompt cuts

**Core question:** When does deterministic context folding save money, and when does trimming built-in harness prompts break harder tasks?

**Canonical journal notes:**

- [2026-12-04: Deterministic context folding cut cost per solve 28% at a 64K cap without losing solves](2026-12-04-context-folding.md) (KEEP deterministic folding at 64K cap (disclosed 16-trial top-up))
- [2026-11-06: Grader bugs hid a null on QM's gstack edition, while forcing skills cost 27 points and easy prompt cuts broke hard memory tasks](2026-11-06-qm-s1-edition.md) (FIX-METHOD / FIX-SKILL on QM gstack edition (corrected 2026-11-29); KEEP Claude Code memory-skills + tool-descriptions)

**All benchmark folders in this theme (6):**

| Date | Study folder | Status | Outcome / verdict |
|---|---|---|---|
| 2026-12-07 | [2026-11-30-context-folding](../benchmarks/2026-11-30-context-folding/report.md) | reported | KEEP (adoption) |
| 2026-12-02 | [2026-11-10-harness-zero-h2h-recall-rerun](../benchmarks/2026-11-10-harness-zero-h2h-recall-rerun/report.md) | reported | FIX-METHOD |
| 2026-11-08 | [2026-11-06-prompt-archaeology-joint](../benchmarks/2026-11-06-prompt-archaeology-joint/report.md) | reported | KEEP (baseline) |
| 2026-11-07 | [2026-11-06-harness-zero-h2h](../benchmarks/2026-11-06-harness-zero-h2h/report.md) | reported | FIX-METHOD |
| 2026-11-06 | [2026-11-01-prompt-archaeology](../benchmarks/2026-11-01-prompt-archaeology/report.md) | reported | CUT-CANDIDATE |
| 2026-11-06 | [2026-10-31-harness-zero-select](../benchmarks/2026-10-31-harness-zero-select/report.md) | reported | CUT-CANDIDATE |

## Model shootouts & cost-quality trade-offs

**Core question:** Which coding models beat or match Opus 5.5 in third-party harnesses, and when is a 2.5x to 3x model premium worth paying?

**Canonical journal notes:**

- [2026-11-16: Opus 5.5 held the coding default in third-party harnesses, while Fable 5.2 reversed its loss on 107 fresh GitHub issues](2026-11-16-frontier-shootout-and-fable.md) (KEEP Opus 5.5 default; consider Fable 5.2 only if extra solve > ~$26-$31; withdraw diagnosis rule)

**All benchmark folders in this theme (8):**

| Date | Study folder | Status | Outcome / verdict |
|---|---|---|---|
| 2026-12-23 | [2026-12-frontier-hard-bugs](../benchmarks/2026-12-frontier-hard-bugs/report.md) | reported | No advice: each model fixed all four bugs once, too easy to tell them apart |
| 2026-12-23 | [2026-12-frontier-job-fit](../benchmarks/2026-12-frontier-job-fit/report.md) | reported | No advice: each model passed all five working tasks once; a sixth was impossible |
| 2026-11-28 | [2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md) | reported | Scoreboard (QM vs field on Opus 5.5 & GPT-6.2 Sol) |
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | reported | KEEP (Opus 5.5 coding default in third-party harnesses) |
| 2026-11-25 | [2026-11-09-particle-swap](../benchmarks/2026-11-09-particle-swap/report.md) | reported | Scoreboard (Opus & Sol +20.3 to +23.3 pp over particle-1) |
| 2026-11-16 | [2026-11-14-fable-diagnosis](../benchmarks/2026-11-14-fable-diagnosis/report.md) | reported | Withdraw diagnosis routing rule (Fable +6.5 pp at ~2.5x cost) |
| 2026-11-12 | [2026-11-12-fable-5-2-coding-cc322](../benchmarks/2026-11-12-fable-5-2-coding-cc322/report.md) | reported | KEEP (baseline) |
| 2026-11-11 | [2026-11-09-fable-5-2-coding](../benchmarks/2026-11-09-fable-5-2-coding/report.md) | reported | KEEP (baseline) |

## Code review & workflow compliance

**Core question:** Does gstack /review catch more proven bugs than plain review prompts, and do agents follow multi-step skills or tool hooks?

**Canonical journal notes:**

- [2026-12-07: gstack /review caught +13.5 pp more proven bugs in Claude Code, but noisy clean controls left false alarms undecided](2026-12-07-review-proven-bugs.md) (INCONCLUSIVE overall (recall win proven; false-alarm control floor missed))
- [2026-11-06: Grader bugs hid a null on QM's gstack edition, while forcing skills cost 27 points and easy prompt cuts broke hard memory tasks](2026-11-06-qm-s1-edition.md) (FIX-METHOD / FIX-SKILL on QM gstack edition (corrected 2026-11-29); KEEP Claude Code memory-skills + tool-descriptions)
- [2026-11-02: Loading a skill did not make Opus 5.5 follow its steps (0/46 sessions), and Opus bypassed a tool hook via Bash 40 times](2026-11-02-opus-gstack-steps-not-followed.md) (CUT-CANDIDATE for text-only skill steps; FIX-METHOD / NOT ADDED for Edit-only reproduce-first hook)

**All benchmark folders in this theme (11):**

| Date | Study folder | Status | Outcome / verdict |
|---|---|---|---|
| 2026-12-07 | [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) | reported | INCONCLUSIVE |
| 2026-12-02 | [2026-11-10-gstack-skill-ablation](../benchmarks/2026-11-10-gstack-skill-ablation/results/README.md) | reported | FIX-METHOD |
| 2026-12-02 | [2026-11-03-investigate-gate](../benchmarks/2026-11-03-investigate-gate/report.md) | reported | FIX-METHOD |
| 2026-12-02 | [2026-11-01-opus-gstack-follow](../benchmarks/2026-11-01-opus-gstack-follow/report.md) | reported | CUT-CANDIDATE |
| 2026-11-30 | [2026-11-06-qm-s1-edition](../benchmarks/2026-11-06-qm-s1-edition/correction/README.md) | reported | FIX-METHOD |
| 2026-11-29 | [2026-11-26-gstack-cheap-model](../benchmarks/2026-11-26-gstack-cheap-model/report.md) | reported | FIX-METHOD |
| 2026-11-25 | [2026-11-review-real-bugs](../benchmarks/2026-11-review-real-bugs/report.md) | reported | KEEP (recall only; corrected 2026-11-25) |
| 2026-11-18 | [2026-11-10-gstack-delivery](../benchmarks/2026-11-10-gstack-delivery/results/README.md) | reported | CUT-CANDIDATE / FIX-METHOD |
| 2026-11-06 | [2026-11-03-qm-s1-gstack-probe](../benchmarks/2026-11-03-qm-s1-gstack-probe/report.md) | reported | FIX-METHOD |
| 2026-11-02 | [2026-11-01-tool-discipline-start](../benchmarks/2026-11-01-tool-discipline-start/report.md) | reported | FIX-METHOD |
| 2026-10-31 | [2026-10-30-gstack-native-pilot](../benchmarks/2026-10-30-gstack-native-pilot/PREREGISTRATION.md) | prereg-only | Prereg only (no report) |

## Benchmark calibration, canaries & tooling

**Core question:** How do we calibrate task difficulty, check regression canaries, and validate replication tooling?

**All benchmark folders in this theme (15):**

| Date | Study folder | Status | Outcome / verdict |
|---|---|---|---|
| 2026-12-02 | [2026-10-30-laneb-tb2-replication](../benchmarks/2026-10-30-laneb-tb2-replication/PREREGISTRATION.md) | prereg-only | Prereg only (no report) |
| 2026-11-19 | [2026-11-09-regression-canary](../benchmarks/2026-11-09-regression-canary/report.md) | reported | KEEP (tooling) |
| 2026-11-07 | [2026-11-02-v04-cal-r1](../benchmarks/2026-11-02-v04-cal-r1/report.md) | reported | FIX-METHOD |
| 2026-11-06 | [2026-11-02-v04-transfer](../benchmarks/2026-11-02-v04-transfer/PREREGISTRATION.md) | prereg-only (raw results, no report.md) | Prereg only / raw transfer results (no report.md) |
| 2026-11-06 | [2026-11-02-v04-frozen-dev](../benchmarks/2026-11-02-v04-frozen-dev/PREREGISTRATION.md) | prereg-only (cancelled) | Cancelled prereg (2-trial canary only; no report.md) |
| 2026-11-06 | [2026-11-02-v04-cal-r4](../benchmarks/2026-11-02-v04-cal-r4/PREREGISTRATION.md) | prereg-only (raw results, no report.md) | Prereg only / raw calibration results (no report.md) |
| 2026-11-06 | [2026-11-02-v04-cal-r3](../benchmarks/2026-11-02-v04-cal-r3/PREREGISTRATION.md) | prereg-only (raw results, no report.md) | Prereg only / raw calibration results (no report.md) |
| 2026-11-06 | [2026-11-02-v04-cal-r2](../benchmarks/2026-11-02-v04-cal-r2/PREREGISTRATION.md) | prereg-only (raw results, no report.md) | Prereg only / raw calibration results (no report.md) |
| 2026-11-06 | [2026-11-01-replicate-validation](../benchmarks/2026-11-01-replicate-validation/report.md) | reported | Tooling validation (replication bundle verified on Sonnet 5.5) |
| 2026-11-03 | [2026-10-31-v03-opus-dev](../benchmarks/2026-10-31-v03-opus-dev/report.md) | reported | FIX-METHOD |
| 2026-11-03 | [2026-10-30-v03-ar-reread](../benchmarks/2026-10-30-v03-ar-reread/report.md) | reported | Method pilot (v0.3 Haiku reread calibration) |
| 2026-11-03 | [2026-10-29-v03-pilot](../benchmarks/2026-10-29-v03-pilot/report.md) | reported | Method pilot (v0.3 dev Haiku calibration) |
| 2026-11-03 | [2026-10-25-v02-pilot](../benchmarks/2026-10-25-v02-pilot/report.md) | reported | Appendix pilot (v0.2 dev Haiku) |
| 2026-11-03 | [2026-10-25-v02-heldout](../benchmarks/2026-10-25-v02-heldout/report.md) | reported | Appendix run (v0.2 held-out Haiku/Sonnet) |
| 2026-10-22 | [2026-10-22-m0-smoke](../benchmarks/2026-10-22-m0-smoke/PREREGISTRATION.md) | prereg-only | Prereg only (smoke plan; no report) |
