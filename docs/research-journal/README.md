# Research Journal

[Journal Hub](README.md) · [By Date](by-date.md) · [By Exact Model](by-model.md) · [By Harness & Version](by-harness.md) · [By Research Question](by-question.md) · [Note Template](TEMPLATE.md)

> **Sister Research Journal:** This journal covers **agent harnesses, models, memory, context,**
> **and add-ons (model held fixed)** in `garrytan/g-harness-evals`. For **workflow skills,**
> **code-review prompts, and skill ablations**, see the [garrytan/gstack-evals Research Journal](https://github.com/garrytan/gstack-evals/blob/main/docs/research-journal/README.md)
> ([README overview](https://github.com/garrytan/gstack-evals#research-journal)). Cross-repo themes
> are linked here only after public results are frozen and published.

**Plain-English, evidence-pinned notes on what our controlled harness and model experiments actually changed in our minds.** Each dated note states the question, leads with any reversal or key outcome, separates model effects from harness effects, preserves counterexamples and nulls, and splits offline $0 receipt verification from paid live reruns. Raw per-run reports stay frozen under [docs/benchmarks/](../benchmarks/), and generated rankings stay under [docs/rankings.md](../rankings.md).

## Four ways to browse

- **[By Date](by-date.md):** reverse-chronological timeline of all 16 dated journal notes, all 93 benchmark folders, and all 15 standalone findings.
- **[By Exact Model & Version](by-model.md):** every evaluated model ID kept separate across generations (built from structured run metadata), with observer, judge, extraction, and housekeeping roles separated and unpinned legacy runs marked explicitly.
- **[By Harness & Version](by-harness.md):** every pinned harness and add-on release (`Pi`, `Claude Code`, `Codex`, `OpenClaw`, `Hermes Agent`, `QM`, `Gemini CLI`, `Grok Build`, `Muse Code`, `gbrain`, `gstack`), with unpinned legacy runs flagged explicitly.
- **[By Research Question](by-question.md):** jump straight from a practitioner question (stop-gates, orchestration, memory, access control, scaling rules/skills/MCPs, model shootouts, code review) to every relevant study and null.

## 1-minute ongoing update convention

Whenever a new counted benchmark or major additive correction merges to `main`, keep the journal current in four small steps:

1. **Create one dated note** at `docs/research-journal/YYYY-MM-DD-<slug>.md` copied from [TEMPLATE.md](TEMPLATE.md), filling all 10 plain-English sections (splitting offline $0 analysis verification from live paid rerun instructions in Section 8).
2. **Add one row** to the dated notes table below and update the four browse views (`by-date.md`, `by-model.md`, `by-harness.md`, `by-question.md`) plus the Complete Inventory table below.
3. **Never mutate a frozen `report.md`.** If a post-merge erratum or re-grade lands, add a dated folder under `docs/corrections/`, link it from [docs/corrections.md](../corrections.md), and reference it in Section 9 of the matching journal note.
4. **Run the keyless checks** (`python3 scripts/check-links.py`, `bun test ./tests/research-journal.test.ts`, and `bun scripts/public-safety/check.ts --base origin/main --head HEAD`) before opening the PR.

## Dated journal notes (newest first)

| Date | Note | Core takeaway / verdict | Linked errata |
|---|---|---|---|
| 2026-12-14 | [Standalone cross-family stop-gate reversed its 18-task promise on 52 tasks](2026-12-14-opus-stop-gate-52.md) | KEEP plain Pi 1.5.0 (scoped to this standalone prose observer) | [Errata](../corrections/2026-12-16-opus-stop-gate-52/README.md) |
| 2026-12-14 | [Replacing model-driven orchestration cut cost 32% to 57%, yet 0/3 models cleared adoption gates](2026-12-14-simplify-278121.md) | KEEP existing orchestration (0/3 models cleared gates) | None |
| 2026-12-14 | [Curated LESSONS.md beat keyword search and structured episode storage on solve rate and cost](2026-12-14-execution-memory.md) | FIX-METHOD on gbrain-candidate; default to curated LESSONS.md | None |
| 2026-12-13 | [Adding notes, review, and folding onto Pi 1.5.0 cost 51% more per solve on Opus without lifting solves](2026-12-13-ideal-harness-v2.md) | KEEP plain Pi 1.5.0 on Opus 5.5 and Gemini 4 Neon | [Errata](../corrections/2026-12-16-opus-stop-gate-52/README.md) |
| 2026-12-13 | [OpenClaw 2026.12.10 fixed its memory crashes on GPT-6.3 Astra, while Codex silent refusals jumped in 34 hours](2026-12-13-openclaw-2026-12-10-astra.md) | Codex advice withdrawn 2026-12-23. First published as KEEP Codex 0.165.0 (OpenClaw 2026.12.10 and QM close behind) | [Errata](../corrections/2026-12-23/README.md) |
| 2026-12-12 | [On GPT-6.3 Astra, Codex led 4 third-party harnesses, driven largely by silent HTTP 200 refusals outside Codex](2026-12-12-gpt-6.3-astra-scoreboard.md) | Codex ran on fallback settings (corrected 2026-12-23). Codex 0.165.0: 87.8% at $0.76/solve (tied Pi at 1.00x cost; +10.9 to +14.7 pp over Pi/Hermes/OpenClaw; refreshed 2026-12-13; see docs/rankings.md) | [Errata](../corrections.md) |
| 2026-12-08 | [On Gemini 4 Neon, Pi 1.5.0 cut cost per solve 21% below Gemini CLI at comparable pass rate](2026-12-08-gemini-neon-scoreboard.md) | Pi 1.5.0: $1.16/solve (0.79x [0.71x, 0.89x] vs Gemini CLI) at 74.0% pass rate (see docs/rankings.md) | None |
| 2026-12-07 | [gstack /review caught +13.5 pp more proven bugs in Claude Code, but noisy clean controls left false alarms undecided](2026-12-07-review-proven-bugs.md) | INCONCLUSIVE overall (recall win proven; false-alarm control floor missed) | [Errata](../corrections/2026-11-25/README.md) |
| 2026-12-06 | [Plain project notes and a 9-line owner card beat stacked add-ons on returning work](2026-12-06-owner-identity-and-return-memory.md) | KEEP plain notes & owner card; FIX-METHOD on standalone importer & stacked add-ons | [Errata](../corrections/2026-12-23/README.md) |
| 2026-12-04 | [Deterministic context folding cut cost per solve 28% at a 64K cap without losing solves](2026-12-04-context-folding.md) | KEEP deterministic folding at 64K cap (disclosed 16-trial top-up) | None |
| 2026-11-30 | [Frontier models follow 97.5% of delivered rules and pick accurately up to 300 MCPs, but skills degrade past 100](2026-11-30-rules-skills-and-mcp-at-scale.md) | KEEP in-window rule placement & deferred MCP search; FIX-METHOD on skill resolver gate | [Errata](../benchmarks/2026-11-19-rules-at-scale/PREREGISTRATION.md#correction-after-the-results-2026-11-28-no-trial-affected), [Codex](../corrections/2026-12-23/README.md) |
| 2026-11-16 | [Opus 5.5 held the coding default in third-party harnesses, while Fable 5.2 reversed its loss on 107 fresh GitHub issues](2026-11-16-frontier-shootout-and-fable.md) | KEEP Opus 5.5 default; consider Fable 5.2 only if extra solve > ~$26-$31; withdraw diagnosis rule | [Errata](../corrections/2026-11-23/README.md), [2026-12-22](../corrections/2026-12-22/README.md) |
| 2026-11-09 | [Access control belongs in the tool, not the prompt (0/330 leaks with reader labels and per-person keys)](2026-11-09-gbrain-access-leaks.md) | KEEP tool-enforced reader labels + per-person keys; CUT-CANDIDATE for unscoped shared tokens | [Errata](../corrections/2026-11-11/README.md), [Codex](../corrections/2026-12-23/README.md) |
| 2026-11-07 | [With the model held fixed, plain harnesses separated far more on cost per solve (up to 2.2x) than on pass rate](2026-11-07-frontier-harness.md) | 5/6 third-party setups within 15 pp; prompt-cache writes drove cost gaps | [Errata](../corrections/2026-11-09/README.md), [2026-12-22](../corrections/2026-12-22/README.md) |
| 2026-11-06 | [Grader bugs hid a null on QM's gstack edition, while forcing skills cost 27 points and easy prompt cuts broke hard memory tasks](2026-11-06-qm-s1-edition.md) | FIX-METHOD / FIX-SKILL on QM gstack edition (corrected 2026-11-29); KEEP Claude Code memory-skills + tool-descriptions | [Errata](../benchmarks/2026-11-06-qm-s1-edition/correction/README.md) |
| 2026-11-02 | [Loading a skill did not make Opus 5.5 follow its steps (0/46 sessions), and Opus bypassed a tool hook via Bash 40 times](2026-11-02-opus-gstack-steps-not-followed.md) | CUT-CANDIDATE for text-only skill steps; FIX-METHOD / NOT ADDED for Edit-only reproduce-first hook | [Errata](../corrections/2026-11-10/README.md) |

## Complete inventory & explicit gaps reconciliation

This table reconciles **100% of the repository's 93 benchmark folders** (`docs/benchmarks/`) and **100% of its 15 standalone findings files** (`findings/`) against [docs/reports-index.md](../reports-index.md) and [docs/backfill-inventory.md](../backfill-inventory.md), without duplicating full report bodies. Status counts match `docs/backfill-inventory.md` exactly:

- **Benchmark folders:** **93 total** (67 indexed in `docs/scoreboard/reports.json`, 26 unindexed; **82 reported** [3 published under the eight-part [report standard](../report-standard.md) + 79 legacy-format reported runs] and **11 prereg-only** [4 `v04` folders with raw results but no `report.md` linking `PREREGISTRATION.md`, 1 cancelled, 1 design-only, 1 superseded, and 4 plans without counted results]).
- **Known metadata & artifact gaps (surfaced transparently):** 5 reported folders use an alternate entry document (`README.md` or `results/README.md`) instead of `report.md`; 1 reported folder lacks a `scripts/verify/runs/` recipe (`2026-11-17-gbrain-install`); 2 legacy folders omit exact API model strings in their reports; 23 legacy folders omit exact host-harness version strings in their top-level doc (several still pin `gbrain` or `gstack`, shown in [By Harness & Version](by-harness.md)).
- **Standalone findings:** **15 total** under `findings/` (5 frontier topic pages, 4 topic addenda, 2 frontier claim files, 1 guest pilot from `garrytan/gstack-evals`, and 3 legacy Sonnet/Haiku-only claim files marked not for publication).

### A. All 93 benchmark folders (`docs/benchmarks/`)

| Folder | Date | Commit | Indexed | Status | Journal note | Explicit gaps / notes |
|---|---|---|---|---|---|---|
| [2026-12-frontier-hard-bugs](../benchmarks/2026-12-frontier-hard-bugs/report.md) | 2026-12-23 | `9c4d2a9` | yes | reported | Inventory only | 8-part standard |
| [2026-12-frontier-job-fit](../benchmarks/2026-12-frontier-job-fit/report.md) | 2026-12-23 | `65d5791` | yes | reported | Inventory only | 8-part standard |
| [2026-12-simplify-278121](../benchmarks/2026-12-simplify-278121/report.md) | 2026-12-14 | `0910a0b` (#84) | yes | reported | [Note](2026-12-14-simplify-278121.md) | None (8-part standard, pinned, verified) |
| [2026-12-opus-stop-gate-52](../benchmarks/2026-12-opus-stop-gate-52/report.md) | 2026-12-14 | `852a2a7` (#90) | yes | reported | [Note](2026-12-14-opus-stop-gate-52.md) | None (8-part standard, pinned, verified) |
| [2026-12-execution-memory](../benchmarks/2026-12-execution-memory/report.md) | 2026-12-14 | `9bf3370` (#83) | yes | reported | [Note](2026-12-14-execution-memory.md) | legacy format (pre-8-part) |
| [2026-12-openclaw-2026-12-10-astra](../benchmarks/2026-12-openclaw-2026-12-10-astra/report.md) | 2026-12-13 | `1c50a48` (#80) | yes | reported | [Note](2026-12-13-openclaw-2026-12-10-astra.md) | legacy format (pre-8-part) |
| [2026-12-ideal-harness-v2](../benchmarks/2026-12-ideal-harness-v2/report.md) | 2026-12-13 | `7f1175e` (#74) | yes | reported | [Note](2026-12-13-ideal-harness-v2.md) | legacy format (pre-8-part) |
| [2026-12-gpt-6.3-astra-scoreboard](../benchmarks/2026-12-gpt-6.3-astra-scoreboard/report.md) | 2026-12-12 | `6fd9e26` (#73) | yes | reported | [Note](2026-12-12-gpt-6.3-astra-scoreboard.md) | legacy format (pre-8-part) |
| [2026-12-always-on-engineer-w3](../benchmarks/2026-12-always-on-engineer-w3/report.md) | 2026-12-11 | `b65f963` (#62) | yes | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) | legacy format (pre-8-part) |
| [2026-12-gemini-neon-scoreboard](../benchmarks/2026-12-gemini-neon-scoreboard/report.md) | 2026-12-08 | `54ca69b` (#47) | yes | reported | [Note](2026-12-08-gemini-neon-scoreboard.md) | legacy format (pre-8-part) |
| [2026-12-always-on-engineer-w2](../benchmarks/2026-12-always-on-engineer-w2/report.md) | 2026-12-08 | `fbadda2` (#52) | yes | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) | legacy format (pre-8-part) |
| [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) | 2026-12-07 | `9d426e8` (#46) | no | reported | [Note](2026-12-07-review-proven-bugs.md) | unindexed in reports.json; legacy format (pre-8-part) |
| [2026-12-05-always-on-week-qm](../benchmarks/2026-12-05-always-on-week-qm/report.md) | 2026-12-07 | `9d426e8` (#46) | yes | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) | legacy format (pre-8-part) |
| [2026-11-30-context-folding](../benchmarks/2026-11-30-context-folding/report.md) | 2026-12-07 | `9d426e8` (#46) | yes | reported | [Note](2026-12-04-context-folding.md) | legacy format (pre-8-part) |
| [2026-12-06-owner-identity-b2](../benchmarks/2026-12-06-owner-identity-b2/report.md) | 2026-12-06 | `b8295c1` (#38) | yes | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) | legacy format (pre-8-part) |
| [2026-12-always-on-engineer](../benchmarks/2026-12-always-on-engineer/report.md) | 2026-12-04 | `8723d78` (#21) | yes | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) | legacy format (pre-8-part) |
| [2026-12-return-to-project](../benchmarks/2026-12-return-to-project/report.md) | 2026-12-03 | `ab4aed9` (#13) | yes | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) | legacy format (pre-8-part) |
| [2026-11-21-owner-identity](../benchmarks/2026-11-21-owner-identity/report.md) | 2026-12-02 | `66ec474` | yes | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) | legacy format (pre-8-part) |
| [2026-11-10-harness-zero-h2h-recall-rerun](../benchmarks/2026-11-10-harness-zero-h2h-recall-rerun/report.md) | 2026-12-02 | `f33a79f` | no | reported | Inventory only | unindexed in reports.json; legacy format (pre-8-part) |
| [2026-11-10-gstack-skill-ablation](../benchmarks/2026-11-10-gstack-skill-ablation/results/README.md) | 2026-12-02 | `f33a79f` | no | reported | Inventory only | unindexed in reports.json; alt doc (README.md / results/README.md); legacy format (pre-8-part) |
| [2026-11-03-investigate-gate](../benchmarks/2026-11-03-investigate-gate/report.md) | 2026-12-02 | `f33a79f` | yes | reported | [Note](2026-11-02-opus-gstack-steps-not-followed.md) | unpinned model string (legacy); legacy format (pre-8-part) |
| [2026-11-01-opus-gstack-follow](../benchmarks/2026-11-01-opus-gstack-follow/report.md) | 2026-12-02 | `f33a79f` | yes | reported | [Note](2026-11-02-opus-gstack-steps-not-followed.md) | unpinned model string (legacy); legacy format (pre-8-part) |
| [2026-10-30-laneb-tb2-replication](../benchmarks/2026-10-30-laneb-tb2-replication/PREREGISTRATION.md) | 2026-12-02 | `f33a79f` | yes | prereg-only | Inventory only | plan only (no counted results) |
| [2026-11-mcp-at-scale](../benchmarks/2026-11-mcp-at-scale/report.md) | 2026-11-30 | `dc86292` | no | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) | unindexed in reports.json; legacy format (pre-8-part) |
| [2026-11-06-qm-s1-edition](../benchmarks/2026-11-06-qm-s1-edition/correction/README.md) | 2026-11-30 | `8e45a86` | yes | reported | [Note](2026-11-06-qm-s1-edition.md) | legacy format (pre-8-part) |
| [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) | 2026-11-29 | `d656e30` | no | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) | unindexed in reports.json; legacy format (pre-8-part) |
| [2026-11-26-gstack-cheap-model](../benchmarks/2026-11-26-gstack-cheap-model/report.md) | 2026-11-29 | `55e805d` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-12-c2-standing-rules](../benchmarks/2026-12-c2-standing-rules/report.md) | 2026-11-28 | `17b4025` | no | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) | unindexed in reports.json; unpinned host harness version (legacy); legacy format (pre-8-part) |
| [2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md) | 2026-11-28 | `12d1ed1` | no | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) | unindexed in reports.json; alt doc (README.md / results/README.md); legacy format (pre-8-part) |
| [2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md) | 2026-11-28 | `1477c84` | no | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) | unindexed in reports.json; legacy format (pre-8-part) |
| [2026-11-24-gbrain-first-wow](../benchmarks/2026-11-24-gbrain-first-wow/report.md) | 2026-11-27 | `559d24d` | no | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) | unindexed in reports.json; legacy format (pre-8-part) |
| [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | 2026-11-27 | `ce73fe6` | no | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) | unindexed in reports.json; alt doc (README.md / results/README.md); legacy format (pre-8-part) |
| [2026-11-09-gbrain-access-leaks](../benchmarks/2026-11-09-gbrain-access-leaks/report.md) | 2026-11-26 | `c10e108` | no | reported | [Note](2026-11-09-gbrain-access-leaks.md) | unindexed in reports.json; unpinned host harness version (legacy); legacy format (pre-8-part) |
| [2026-11-review-real-bugs](../benchmarks/2026-11-review-real-bugs/report.md) | 2026-11-25 | `7c2c79f` | no | reported | [Note](2026-12-07-review-proven-bugs.md) | unindexed in reports.json; unpinned host harness version (legacy); legacy format (pre-8-part) |
| [2026-11-09-particle-swap](../benchmarks/2026-11-09-particle-swap/report.md) | 2026-11-25 | `d943fa8` | no | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) | unindexed in reports.json; legacy format (pre-8-part) |
| [2026-11-09-failure-mining](../benchmarks/2026-11-09-failure-mining/report.md) | 2026-11-25 | `d943fa8` | no | reported | [Note](2026-11-09-gbrain-access-leaks.md) | unindexed in reports.json; legacy format (pre-8-part) |
| [2026-11-08-skill-resolver](../benchmarks/2026-11-08-skill-resolver/report.md) | 2026-11-25 | `d943fa8` | no | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) | unindexed in reports.json; legacy format (pre-8-part) |
| [2026-11-07-frontier-harness](../benchmarks/2026-11-07-frontier-harness/report.md) | 2026-11-25 | `d943fa8` | yes | reported | [Note](2026-11-07-frontier-harness.md) | legacy format (pre-8-part) |
| [2026-11-22-always-on-week](../benchmarks/2026-11-22-always-on-week/report.md) | 2026-11-24 | `c16884d` | no | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) | unindexed in reports.json; legacy format (pre-8-part) |
| [2026-11-20-h10-rule-placement-rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md) | 2026-11-24 | `856d83a` | no | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) | unindexed in reports.json; legacy format (pre-8-part) |
| [2026-11-21-shared-brain-access](../benchmarks/2026-11-21-shared-brain-access/report.md) | 2026-11-23 | `4fadc30` | no | reported | [Note](2026-11-09-gbrain-access-leaks.md) | unindexed in reports.json; legacy format (pre-8-part) |
| [2026-11-17-gbrain-install](../benchmarks/2026-11-17-gbrain-install/results/README.md) | 2026-11-22 | `f3987ab` | no | reported | Inventory only | unindexed in reports.json; alt doc (README.md / results/README.md); no verify recipe; legacy format (pre-8-part) |
| [2026-11-09-regression-canary](../benchmarks/2026-11-09-regression-canary/report.md) | 2026-11-19 | `22b9514` | no | reported | Inventory only | unindexed in reports.json; legacy format (pre-8-part) |
| [2026-11-10-gstack-delivery](../benchmarks/2026-11-10-gstack-delivery/results/README.md) | 2026-11-18 | `a6c617e` | no | reported | Inventory only | unindexed in reports.json; alt doc (README.md / results/README.md); legacy format (pre-8-part) |
| [2026-11-14-fable-diagnosis](../benchmarks/2026-11-14-fable-diagnosis/report.md) | 2026-11-16 | `bb4240b` | no | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) | unindexed in reports.json; legacy format (pre-8-part) |
| [2026-11-14-shared-bot-scope](../benchmarks/2026-11-14-shared-bot-scope/report.md) | 2026-11-15 | `abc7889` | no | reported | [Note](2026-11-09-gbrain-access-leaks.md) | unindexed in reports.json; legacy format (pre-8-part) |
| [2026-11-12-fable-5-2-coding-cc322](../benchmarks/2026-11-12-fable-5-2-coding-cc322/report.md) | 2026-11-12 | `5cb4b91` | no | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) | unindexed in reports.json; legacy format (pre-8-part) |
| [2026-11-09-fable-5-2-coding](../benchmarks/2026-11-09-fable-5-2-coding/report.md) | 2026-11-11 | `2e7c990` | no | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) | unindexed in reports.json; legacy format (pre-8-part) |
| [2026-11-07-h10-instruction-placement](../benchmarks/2026-11-07-h10-instruction-placement/report.md) | 2026-11-08 | `c6d738c` | yes | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) | legacy format (pre-8-part) |
| [2026-11-06-prompt-archaeology-joint](../benchmarks/2026-11-06-prompt-archaeology-joint/report.md) | 2026-11-08 | `df05803` | yes | reported | [Note](2026-11-06-qm-s1-edition.md) | legacy format (pre-8-part) |
| [2026-11-06-harness-zero-h2h](../benchmarks/2026-11-06-harness-zero-h2h/report.md) | 2026-11-07 | `3adb6f5` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-11-02-v04-cal-r1](../benchmarks/2026-11-02-v04-cal-r1/report.md) | 2026-11-07 | `9813b33` | yes | reported | Inventory only | unpinned host harness version (legacy); legacy format (pre-8-part) |
| [2026-11-01-waterfall-frontier](../benchmarks/2026-11-01-waterfall-frontier/report.md) | 2026-11-07 | `c154fe0` | yes | reported | [Note](2026-11-07-frontier-harness.md) | legacy format (pre-8-part) |
| [2026-11-03-qm-s1-gstack-probe](../benchmarks/2026-11-03-qm-s1-gstack-probe/report.md) | 2026-11-06 | `19d02fc` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-11-03-qm-c4-told-live](../benchmarks/2026-11-03-qm-c4-told-live/report.md) | 2026-11-06 | `19d02fc` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-11-02-v04-transfer](../benchmarks/2026-11-02-v04-transfer/PREREGISTRATION.md) | 2026-11-06 | `37fc58d` | yes | prereg-only (raw results, no report.md) | Inventory only | raw results without report.md (links PREREGISTRATION.md); unpinned host harness version (legacy) |
| [2026-11-02-v04-frozen-dev](../benchmarks/2026-11-02-v04-frozen-dev/PREREGISTRATION.md) | 2026-11-06 | `745b20f` | yes | prereg-only (cancelled) | Inventory only | cancelled (2-trial uncounted canary only); unpinned host harness version (legacy) |
| [2026-11-02-v04-cal-r4](../benchmarks/2026-11-02-v04-cal-r4/PREREGISTRATION.md) | 2026-11-06 | `745b20f` | yes | prereg-only (raw results, no report.md) | Inventory only | raw results without report.md (links PREREGISTRATION.md); unpinned host harness version (legacy) |
| [2026-11-02-v04-cal-r3](../benchmarks/2026-11-02-v04-cal-r3/PREREGISTRATION.md) | 2026-11-06 | `745b20f` | yes | prereg-only (raw results, no report.md) | Inventory only | raw results without report.md (links PREREGISTRATION.md); unpinned host harness version (legacy) |
| [2026-11-02-v04-cal-r2](../benchmarks/2026-11-02-v04-cal-r2/PREREGISTRATION.md) | 2026-11-06 | `37fc58d` | yes | prereg-only (raw results, no report.md) | Inventory only | raw results without report.md (links PREREGISTRATION.md); unpinned host harness version (legacy) |
| [2026-11-01-replicate-validation](../benchmarks/2026-11-01-replicate-validation/report.md) | 2026-11-06 | `8f6ce68` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-11-01-prompt-archaeology](../benchmarks/2026-11-01-prompt-archaeology/report.md) | 2026-11-06 | `ee8e474` | yes | reported | [Note](2026-11-06-qm-s1-edition.md) | legacy format (pre-8-part) |
| [2026-10-31-harness-zero-select](../benchmarks/2026-10-31-harness-zero-select/report.md) | 2026-11-06 | `ea6cb6f` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-11-04-matrix-mu](../benchmarks/2026-11-04-matrix-mu/report.md) | 2026-11-05 | `22e2076` | yes | reported | [Note](2026-11-07-frontier-harness.md) | legacy format (pre-8-part) |
| [2026-11-01-installer-cc-codex](../benchmarks/2026-11-01-installer-cc-codex/report.md) | 2026-11-04 | `0afed16` | yes | reported | [Note](2026-11-09-gbrain-access-leaks.md) | legacy format (pre-8-part) |
| [2026-11-02-qm-brain-native](../benchmarks/2026-11-02-qm-brain-native/PREREGISTRATION.md) | 2026-11-03 | `94cf424` | yes | prereg-only (design) | Inventory only | design only (no counted results); unpinned host harness version (legacy) |
| [2026-10-31-v03-opus-dev](../benchmarks/2026-10-31-v03-opus-dev/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-10-31-anatomy-instruction-route](../benchmarks/2026-10-31-anatomy-instruction-route/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-10-30-v03-ar-reread](../benchmarks/2026-10-30-v03-ar-reread/report.md) | 2026-11-03 | `214bcc7` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-10-30-host-harness-pilot](../benchmarks/2026-10-30-host-harness-pilot/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-10-29-v03-pilot](../benchmarks/2026-10-29-v03-pilot/report.md) | 2026-11-03 | `214bcc7` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-10-29-v03-installer-dev](../benchmarks/2026-10-29-v03-installer-dev/report.md) | 2026-11-03 | `214bcc7` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-10-28-gbrain-memory-fix-b](../benchmarks/2026-10-28-gbrain-memory-fix-b/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | unpinned host harness version (legacy); legacy format (pre-8-part) |
| [2026-10-26-gbrain-memory](../benchmarks/2026-10-26-gbrain-memory/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | unpinned host harness version (legacy); legacy format (pre-8-part) |
| [2026-10-25-v02-pilot](../benchmarks/2026-10-25-v02-pilot/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | unpinned host harness version (legacy); legacy format (pre-8-part) |
| [2026-10-25-v02-heldout](../benchmarks/2026-10-25-v02-heldout/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | unpinned host harness version (legacy); legacy format (pre-8-part) |
| [2026-10-25-qm-probes-qp07](../benchmarks/2026-10-25-qm-probes-qp07/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-10-25-qm-probes](../benchmarks/2026-10-25-qm-probes/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-10-25-qm-inner-harness](../benchmarks/2026-10-25-qm-inner-harness/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-10-25-gbrain-verbs](../benchmarks/2026-10-25-gbrain-verbs/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | unpinned host harness version (legacy); legacy format (pre-8-part) |
| [2026-10-25-gbrain-scoped](../benchmarks/2026-10-25-gbrain-scoped/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | unpinned host harness version (legacy); legacy format (pre-8-part) |
| [2026-10-25-gbrain-ladder](../benchmarks/2026-10-25-gbrain-ladder/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-10-25-gbrain-installer-hook](../benchmarks/2026-10-25-gbrain-installer-hook/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | unpinned host harness version (legacy); legacy format (pre-8-part) |
| [2026-10-25-gbrain-installer](../benchmarks/2026-10-25-gbrain-installer/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | unpinned host harness version (legacy); legacy format (pre-8-part) |
| [2026-10-25-company-brain](../benchmarks/2026-10-25-company-brain/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | unpinned host harness version (legacy); legacy format (pre-8-part) |
| [2026-10-24-m3-sensitivity-haiku](../benchmarks/2026-10-24-m3-sensitivity-haiku/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | unpinned host harness version (legacy); legacy format (pre-8-part) |
| [2026-10-24-m3-heldout](../benchmarks/2026-10-24-m3-heldout/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-10-24-gbrain-arm](../benchmarks/2026-10-24-gbrain-arm/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | unpinned host harness version (legacy); legacy format (pre-8-part) |
| [2026-10-23-m2-pilot](../benchmarks/2026-10-23-m2-pilot/report.md) | 2026-11-03 | `8cdf70a` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-11-01-tool-discipline-start](../benchmarks/2026-11-01-tool-discipline-start/report.md) | 2026-11-02 | `dde502a` | yes | reported | Inventory only | legacy format (pre-8-part) |
| [2026-10-30-gstack-native-pilot](../benchmarks/2026-10-30-gstack-native-pilot/PREREGISTRATION.md) | 2026-10-31 | `901bd81` | yes | prereg-only | Inventory only | plan only (no counted results) |
| [2026-10-27-gbrain-memory-fix](../benchmarks/2026-10-27-gbrain-memory-fix/PREREGISTRATION.md) | 2026-10-28 | `9806c44` | yes | prereg-only (superseded) | Inventory only | superseded (no counted results); unpinned host harness version (legacy) |
| [2026-10-22-m0-smoke](../benchmarks/2026-10-22-m0-smoke/PREREGISTRATION.md) | 2026-10-22 | `15f6560` | yes | prereg-only | Inventory only | plan only (no counted results); unpinned host harness version (legacy) |

### B. All 15 standalone findings files (`findings/`)

| File | Date | Type | Journal note | Explicit gaps / notes |
|---|---|---|---|---|
| [findings/rule-placement/README.md](../../findings/rule-placement/README.md) | 2026-11-24 | Topic page | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) | Frontier models (Opus 5.5, GPT-6.1 Sol) |
| [findings/shared-brain-access/README.md](../../findings/shared-brain-access/README.md) | 2026-11-23 | Topic page | [Note](2026-11-09-gbrain-access-leaks.md) | Frontier models (Opus 5.5, GPT-6.1/6.2 Sol) |
| [findings/2026-11-01-untold-gbrain-unused.md](../../findings/2026-11-01-untold-gbrain-unused.md) | 2026-11-21 | Legacy claim file | Legacy / guest only | Non-frontier (Sonnet/Haiku only, gbrain v0.60.413.0/431.0; not for publication) |
| [findings/2026-11-01-gbrain-first-no-pass-lift.md](../../findings/2026-11-01-gbrain-first-no-pass-lift.md) | 2026-11-21 | Legacy claim file | Legacy / guest only | Non-frontier (Sonnet/Haiku only, gbrain v0.60.431.0; not for publication) |
| [findings/where-agents-fail/README.md](../../findings/where-agents-fail/README.md) | 2026-11-11 | Topic page | [Note](2026-11-09-gbrain-access-leaks.md) | Failure mining over 1,998 failed frontier trials |
| [findings/2026-11-09-fable-5-2-coding.md](../../findings/2026-11-09-fable-5-2-coding.md) | 2026-11-11 | Claim file | [Note](2026-11-16-frontier-shootout-and-fable.md) | Superseded on CC version by 2026-11-12 cc322 & 2026-11-14 diagnosis |
| [findings/2026-11-09-state-machine-prompt-pilots.md](../../findings/2026-11-09-state-machine-prompt-pilots.md) | 2026-11-10 | Guest pilot | Legacy / guest only | Descriptive 1-run pilot; raw records live in garrytan/gstack-evals |
| [findings/shared-brain-access/addendum-details.md](../../findings/shared-brain-access/addendum-details.md) | 2026-11-08 | Topic addendum | [Note](2026-11-09-gbrain-access-leaks.md) | Addendum to shared-brain-access topic page |
| [findings/rule-placement/addendum-details.md](../../findings/rule-placement/addendum-details.md) | 2026-11-08 | Topic addendum | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) | Addendum to rule-placement topic page |
| [findings/prompt-cuts/addendum-details.md](../../findings/prompt-cuts/addendum-details.md) | 2026-11-08 | Topic addendum | [Note](2026-11-06-qm-s1-edition.md) | Addendum to prompt-cuts topic page |
| [findings/prompt-cuts/README.md](../../findings/prompt-cuts/README.md) | 2026-11-08 | Topic page | [Note](2026-11-06-qm-s1-edition.md) | Prompt-archaeology easy-to-hard reversal |
| [findings/harness-cost/addendum-details.md](../../findings/harness-cost/addendum-details.md) | 2026-11-08 | Topic addendum | [Note](2026-11-07-frontier-harness.md) | Addendum to harness-cost topic page |
| [findings/harness-cost/README.md](../../findings/harness-cost/README.md) | 2026-11-08 | Topic page | [Note](2026-11-07-frontier-harness.md) | Frontier models (Opus 5.5, GPT-6.1 Sol) |
| [findings/2026-11-02-opus-gstack-steps-not-followed.md](../../findings/2026-11-02-opus-gstack-steps-not-followed.md) | 2026-11-06 | Claim file | [Note](2026-11-02-opus-gstack-steps-not-followed.md) | Legacy unpinned model strings |
| [findings/2026-11-01-model-vs-harness.md](../../findings/2026-11-01-model-vs-harness.md) | 2026-11-06 | Legacy claim file | Legacy / guest only | Non-frontier (Sonnet/Haiku only; not for publication) |

## Disclosures

gstack is Garry Tan's own project.

gbrain is Garry Tan's own project.

Disclosure: QM is a project of Y Combinator, which Garry Tan runs.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Hermes.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

Disclosure: OpenAI is now the key benefactor of OpenClaw, and OpenClaw's creator, Peter Steinberger, works for OpenAI.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
