# Research Journal: Browse by Date

[Journal Hub](README.md) · [By Date](by-date.md) · [By Exact Model](by-model.md) · [By Harness & Version](by-harness.md) · [By Research Question](by-question.md) · [Note Template](TEMPLATE.md)

> **Sister Research Journal:** This journal covers **agent harnesses, models, memory, context, and add-ons with the model held fixed** in `garrytan/g-harness-evals`. For **workflow skills, code-review prompts, and skill ablations**, see the companion Research Journal in [garrytan/gstack-evals](https://github.com/garrytan/gstack-evals/blob/main/docs/research-journal/README.md) ([README entry](https://github.com/garrytan/gstack-evals#research-journal) · [findings index](https://github.com/garrytan/gstack-evals/blob/main/docs/findings-index.md)). Cross-repo evaluation themes are linked here only after public results are frozen and published.

Reverse-chronological timeline of all **16 canonical dated journal notes**, all **91 benchmark study folders** under `docs/benchmarks/`, and all **15 standalone files** under `findings/`. For dated errata and re-gradings, see [docs/corrections.md](../corrections.md).

## Canonical dated journal notes (newest first)

| Date | Journal note | Core verdict | Linked errata / updates |
|---|---|---|---|
| 2026-12-14 | [Standalone cross-family stop-gate reversed its 18-task promise on 52 tasks](2026-12-14-opus-stop-gate-52.md) | KEEP plain Pi 1.5.0 (scoped to this standalone prose observer) | [Correction](../corrections/2026-12-16-opus-stop-gate-52/README.md) |
| 2026-12-14 | [Replacing model-driven orchestration cut cost 32% to 57%, yet 0/3 models cleared adoption gates](2026-12-14-simplify-278121.md) | KEEP existing orchestration (0/3 models cleared gates) | None |
| 2026-12-14 | [Curated LESSONS.md beat keyword search and structured episode storage on solve rate and cost](2026-12-14-execution-memory.md) | FIX-METHOD on gbrain-candidate; default to curated LESSONS.md | None |
| 2026-12-13 | [Adding notes, review, and folding onto Pi 1.5.0 cost 51% more per solve on Opus without lifting solves](2026-12-13-ideal-harness-v2.md) | KEEP plain Pi 1.5.0 on Opus 5.5 and Gemini 4 Neon | [Correction](../corrections/2026-12-16-opus-stop-gate-52/README.md) |
| 2026-12-13 | [OpenClaw 2026.12.10 fixed its memory crashes on GPT-6.3 Astra, while Codex silent refusals jumped in 34 hours](2026-12-13-openclaw-2026-12-10-astra.md) | KEEP Codex 0.165.0 (OpenClaw 2026.12.10 and QM close behind) | None |
| 2026-12-12 | [On GPT-6.3 Astra, Codex led 4 third-party harnesses, driven largely by silent HTTP 200 refusals outside Codex](2026-12-12-gpt-6.3-astra-scoreboard.md) | Codex 0.165.0 #1 on GPT-6.3 Astra (refreshed 2026-12-13) | None |
| 2026-12-08 | [On Gemini 4 Neon, Pi 1.5.0 cut cost per solve 21% below Gemini CLI at comparable pass rate](2026-12-08-gemini-neon-scoreboard.md) | Pi 1.5.0 #1 by paired cost per solve on Gemini 4 Neon | None |
| 2026-12-07 | [gstack /review caught +13.5 pp more proven bugs in Claude Code, but noisy clean controls left false alarms undecided](2026-12-07-review-proven-bugs.md) | INCONCLUSIVE overall (recall win proven; false-alarm control floor missed) | [Correction](../corrections/2026-11-25/README.md) |
| 2026-12-06 | [Plain project notes and a 9-line owner card beat stacked add-ons on returning work](2026-12-06-owner-identity-and-return-memory.md) | KEEP plain notes & owner card; FIX-METHOD on standalone importer & stacked add-ons | None |
| 2026-12-04 | [Deterministic context folding cut cost per solve 28% at a 64K cap without losing solves](2026-12-04-context-folding.md) | KEEP deterministic folding at 64K cap (disclosed 16-trial top-up) | None |
| 2026-11-30 | [Frontier models follow 97.5% of delivered rules and pick accurately up to 300 MCPs, but skills degrade past 100](2026-11-30-rules-skills-and-mcp-at-scale.md) | KEEP in-window rule placement & deferred MCP search; FIX-METHOD on skill resolver gate | [Correction](../benchmarks/2026-11-19-rules-at-scale/PREREGISTRATION.md#correction-after-the-results-2026-11-28-no-trial-affected) |
| 2026-11-16 | [Opus 5.5 held the coding default in third-party harnesses, while Fable 5.2 reversed its loss on 107 fresh GitHub issues](2026-11-16-frontier-shootout-and-fable.md) | KEEP Opus 5.5 default; consider Fable 5.2 only if extra solve > ~$26-$31; withdraw diagnosis rule | [Correction](../corrections/2026-11-23/README.md) |
| 2026-11-09 | [Access control belongs in the tool, not the prompt (0/330 leaks with reader labels and per-person keys)](2026-11-09-gbrain-access-leaks.md) | KEEP tool-enforced reader labels + per-person keys; CUT-CANDIDATE for unscoped shared tokens | [Correction](../corrections/2026-11-11/README.md) |
| 2026-11-07 | [With the model held fixed, plain harnesses separated far more on cost per solve (up to 2.2x) than on pass rate](2026-11-07-frontier-harness.md) | 5/6 third-party setups within 15 pp; prompt-cache writes drove cost gaps | [Correction](../corrections/2026-11-09/README.md) |
| 2026-11-06 | [Grader bugs hid a null on QM's gstack edition, while forcing skills cost 27 points and easy prompt cuts broke hard memory tasks](2026-11-06-qm-s1-edition.md) | FIX-METHOD / FIX-SKILL on QM gstack edition (corrected 2026-11-29); KEEP Claude Code memory-skills + tool-descriptions | [Correction](../benchmarks/2026-11-06-qm-s1-edition/correction/README.md) |
| 2026-11-02 | [Loading a skill did not make Opus 5.5 follow its steps (0/46 sessions), and Opus bypassed a tool hook via Bash 40 times](2026-11-02-opus-gstack-steps-not-followed.md) | FIX-METHOD on initial checks; NOT ADDED for Edit-only reproduce-first hook | [Correction](../corrections/2026-11-10/README.md) |

## All 91 benchmark folders (newest first by publication or update date)

| Date | Study folder | Status | Research theme | Journal note |
|---|---|---|---|---|
| 2026-12-14 | [2026-12-simplify-278121](../benchmarks/2026-12-simplify-278121/report.md) | reported | Orchestration & simplification | [Note](2026-12-14-simplify-278121.md) |
| 2026-12-14 | [2026-12-opus-stop-gate-52](../benchmarks/2026-12-opus-stop-gate-52/report.md) | reported | Stop-gates & layered harnesses | [Note](2026-12-14-opus-stop-gate-52.md) |
| 2026-12-14 | [2026-12-execution-memory](../benchmarks/2026-12-execution-memory/report.md) | reported | Memory, notes & owner attribution | [Note](2026-12-14-execution-memory.md) |
| 2026-12-13 | [2026-12-openclaw-2026-12-10-astra](../benchmarks/2026-12-openclaw-2026-12-10-astra/report.md) | reported | Plain harness scoreboards & cost | [Note](2026-12-13-openclaw-2026-12-10-astra.md) |
| 2026-12-13 | [2026-12-ideal-harness-v2](../benchmarks/2026-12-ideal-harness-v2/report.md) | reported | Stop-gates & layered harnesses | [Note](2026-12-13-ideal-harness-v2.md) |
| 2026-12-12 | [2026-12-gpt-6.3-astra-scoreboard](../benchmarks/2026-12-gpt-6.3-astra-scoreboard/report.md) | reported | Plain harness scoreboards & cost | [Note](2026-12-12-gpt-6.3-astra-scoreboard.md) |
| 2026-12-11 | [2026-12-always-on-engineer-w3](../benchmarks/2026-12-always-on-engineer-w3/report.md) | reported | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-08 | [2026-12-gemini-neon-scoreboard](../benchmarks/2026-12-gemini-neon-scoreboard/report.md) | reported | Plain harness scoreboards & cost | [Note](2026-12-08-gemini-neon-scoreboard.md) |
| 2026-12-08 | [2026-12-always-on-engineer-w2](../benchmarks/2026-12-always-on-engineer-w2/report.md) | reported | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-07 | [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) | reported | Code review & workflow compliance | [Note](2026-12-07-review-proven-bugs.md) |
| 2026-12-07 | [2026-12-05-always-on-week-qm](../benchmarks/2026-12-05-always-on-week-qm/report.md) | reported | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-07 | [2026-11-30-context-folding](../benchmarks/2026-11-30-context-folding/report.md) | reported | Context management & prompt cuts | [Note](2026-12-04-context-folding.md) |
| 2026-12-06 | [2026-12-06-owner-identity-b2](../benchmarks/2026-12-06-owner-identity-b2/report.md) | reported | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-04 | [2026-12-always-on-engineer](../benchmarks/2026-12-always-on-engineer/report.md) | reported | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-03 | [2026-12-return-to-project](../benchmarks/2026-12-return-to-project/report.md) | reported | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-02 | [2026-11-21-owner-identity](../benchmarks/2026-11-21-owner-identity/report.md) | reported | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-02 | [2026-11-10-harness-zero-h2h-recall-rerun](../benchmarks/2026-11-10-harness-zero-h2h-recall-rerun/report.md) | reported | Context management & prompt cuts | Inventory only |
| 2026-12-02 | [2026-11-10-gstack-skill-ablation](../benchmarks/2026-11-10-gstack-skill-ablation/results/README.md) | reported | Code review & workflow compliance | Inventory only |
| 2026-12-02 | [2026-11-03-investigate-gate](../benchmarks/2026-11-03-investigate-gate/report.md) | reported | Code review & workflow compliance | [Note](2026-11-02-opus-gstack-steps-not-followed.md) |
| 2026-12-02 | [2026-11-01-opus-gstack-follow](../benchmarks/2026-11-01-opus-gstack-follow/report.md) | reported | Code review & workflow compliance | [Note](2026-11-02-opus-gstack-steps-not-followed.md) |
| 2026-12-02 | [2026-10-30-laneb-tb2-replication](../benchmarks/2026-10-30-laneb-tb2-replication/PREREGISTRATION.md) | plan only | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-30 | [2026-11-mcp-at-scale](../benchmarks/2026-11-mcp-at-scale/report.md) | reported | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-30 | [2026-11-06-qm-s1-edition](../benchmarks/2026-11-06-qm-s1-edition/correction/README.md) | reported | Code review & workflow compliance | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-29 | [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) | reported | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-29 | [2026-11-26-gstack-cheap-model](../benchmarks/2026-11-26-gstack-cheap-model/report.md) | reported | Code review & workflow compliance | Inventory only |
| 2026-11-28 | [2026-12-c2-standing-rules](../benchmarks/2026-12-c2-standing-rules/report.md) | reported | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-28 | [2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md) | reported | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-28 | [2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md) | reported | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-27 | [2026-11-24-gbrain-first-wow](../benchmarks/2026-11-24-gbrain-first-wow/report.md) | reported | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | reported | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-26 | [2026-11-09-gbrain-access-leaks](../benchmarks/2026-11-09-gbrain-access-leaks/report.md) | reported | Shared memory security & access control | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-25 | [2026-11-review-real-bugs](../benchmarks/2026-11-review-real-bugs/report.md) | reported | Code review & workflow compliance | [Note](2026-12-07-review-proven-bugs.md) |
| 2026-11-25 | [2026-11-09-particle-swap](../benchmarks/2026-11-09-particle-swap/report.md) | reported | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-09-failure-mining](../benchmarks/2026-11-09-failure-mining/report.md) | reported | Shared memory security & access control | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-25 | [2026-11-08-skill-resolver](../benchmarks/2026-11-08-skill-resolver/report.md) | reported | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-25 | [2026-11-07-frontier-harness](../benchmarks/2026-11-07-frontier-harness/report.md) | reported | Plain harness scoreboards & cost | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-24 | [2026-11-22-always-on-week](../benchmarks/2026-11-22-always-on-week/report.md) | reported | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-24 | [2026-11-20-h10-rule-placement-rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md) | reported | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-23 | [2026-11-21-shared-brain-access](../benchmarks/2026-11-21-shared-brain-access/report.md) | reported | Shared memory security & access control | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-22 | [2026-11-17-gbrain-install](../benchmarks/2026-11-17-gbrain-install/results/README.md) | reported | Memory, notes & owner attribution | Inventory only |
| 2026-11-19 | [2026-11-09-regression-canary](../benchmarks/2026-11-09-regression-canary/report.md) | reported | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-18 | [2026-11-10-gstack-delivery](../benchmarks/2026-11-10-gstack-delivery/results/README.md) | reported | Code review & workflow compliance | Inventory only |
| 2026-11-16 | [2026-11-14-fable-diagnosis](../benchmarks/2026-11-14-fable-diagnosis/report.md) | reported | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-15 | [2026-11-14-shared-bot-scope](../benchmarks/2026-11-14-shared-bot-scope/report.md) | reported | Shared memory security & access control | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-12 | [2026-11-12-fable-5-2-coding-cc322](../benchmarks/2026-11-12-fable-5-2-coding-cc322/report.md) | reported | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-11 | [2026-11-09-fable-5-2-coding](../benchmarks/2026-11-09-fable-5-2-coding/report.md) | reported | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-08 | [2026-11-07-h10-instruction-placement](../benchmarks/2026-11-07-h10-instruction-placement/report.md) | reported | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-08 | [2026-11-06-prompt-archaeology-joint](../benchmarks/2026-11-06-prompt-archaeology-joint/report.md) | reported | Context management & prompt cuts | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-07 | [2026-11-06-harness-zero-h2h](../benchmarks/2026-11-06-harness-zero-h2h/report.md) | reported | Context management & prompt cuts | Inventory only |
| 2026-11-07 | [2026-11-02-v04-cal-r1](../benchmarks/2026-11-02-v04-cal-r1/report.md) | reported | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-07 | [2026-11-01-waterfall-frontier](../benchmarks/2026-11-01-waterfall-frontier/report.md) | reported | Plain harness scoreboards & cost | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-06 | [2026-11-03-qm-s1-gstack-probe](../benchmarks/2026-11-03-qm-s1-gstack-probe/report.md) | reported | Code review & workflow compliance | Inventory only |
| 2026-11-06 | [2026-11-03-qm-c4-told-live](../benchmarks/2026-11-03-qm-c4-told-live/report.md) | reported | Memory, notes & owner attribution | Inventory only |
| 2026-11-06 | [2026-11-02-v04-transfer](../benchmarks/2026-11-02-v04-transfer/PREREGISTRATION.md) | reported | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-06 | [2026-11-02-v04-frozen-dev](../benchmarks/2026-11-02-v04-frozen-dev/PREREGISTRATION.md) | cancelled | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-06 | [2026-11-02-v04-cal-r4](../benchmarks/2026-11-02-v04-cal-r4/PREREGISTRATION.md) | reported | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-06 | [2026-11-02-v04-cal-r3](../benchmarks/2026-11-02-v04-cal-r3/PREREGISTRATION.md) | reported | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-06 | [2026-11-02-v04-cal-r2](../benchmarks/2026-11-02-v04-cal-r2/PREREGISTRATION.md) | reported | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-06 | [2026-11-01-replicate-validation](../benchmarks/2026-11-01-replicate-validation/report.md) | reported | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-06 | [2026-11-01-prompt-archaeology](../benchmarks/2026-11-01-prompt-archaeology/report.md) | reported | Context management & prompt cuts | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-06 | [2026-10-31-harness-zero-select](../benchmarks/2026-10-31-harness-zero-select/report.md) | reported | Context management & prompt cuts | Inventory only |
| 2026-11-05 | [2026-11-04-matrix-mu](../benchmarks/2026-11-04-matrix-mu/report.md) | reported | Plain harness scoreboards & cost | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-04 | [2026-11-01-installer-cc-codex](../benchmarks/2026-11-01-installer-cc-codex/report.md) | reported | Shared memory security & access control | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-03 | [2026-11-02-qm-brain-native](../benchmarks/2026-11-02-qm-brain-native/PREREGISTRATION.md) | design only | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-31-v03-opus-dev](../benchmarks/2026-10-31-v03-opus-dev/report.md) | reported | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-03 | [2026-10-31-anatomy-instruction-route](../benchmarks/2026-10-31-anatomy-instruction-route/report.md) | reported | Rules, skills & MCPs at scale | Inventory only |
| 2026-11-03 | [2026-10-30-v03-ar-reread](../benchmarks/2026-10-30-v03-ar-reread/report.md) | reported | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-03 | [2026-10-30-host-harness-pilot](../benchmarks/2026-10-30-host-harness-pilot/report.md) | reported | Plain harness scoreboards & cost | Inventory only |
| 2026-11-03 | [2026-10-29-v03-pilot](../benchmarks/2026-10-29-v03-pilot/report.md) | reported | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-03 | [2026-10-29-v03-installer-dev](../benchmarks/2026-10-29-v03-installer-dev/report.md) | reported | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-28-gbrain-memory-fix-b](../benchmarks/2026-10-28-gbrain-memory-fix-b/report.md) | reported | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-26-gbrain-memory](../benchmarks/2026-10-26-gbrain-memory/report.md) | reported | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-25-v02-pilot](../benchmarks/2026-10-25-v02-pilot/report.md) | reported | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-03 | [2026-10-25-v02-heldout](../benchmarks/2026-10-25-v02-heldout/report.md) | reported | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-03 | [2026-10-25-qm-probes-qp07](../benchmarks/2026-10-25-qm-probes-qp07/report.md) | reported | Plain harness scoreboards & cost | Inventory only |
| 2026-11-03 | [2026-10-25-qm-probes](../benchmarks/2026-10-25-qm-probes/report.md) | reported | Plain harness scoreboards & cost | Inventory only |
| 2026-11-03 | [2026-10-25-qm-inner-harness](../benchmarks/2026-10-25-qm-inner-harness/report.md) | reported | Plain harness scoreboards & cost | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-verbs](../benchmarks/2026-10-25-gbrain-verbs/report.md) | reported | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-scoped](../benchmarks/2026-10-25-gbrain-scoped/report.md) | reported | Shared memory security & access control | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-ladder](../benchmarks/2026-10-25-gbrain-ladder/report.md) | reported | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-installer-hook](../benchmarks/2026-10-25-gbrain-installer-hook/report.md) | reported | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-installer](../benchmarks/2026-10-25-gbrain-installer/report.md) | reported | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-25-company-brain](../benchmarks/2026-10-25-company-brain/report.md) | reported | Shared memory security & access control | Inventory only |
| 2026-11-03 | [2026-10-24-m3-sensitivity-haiku](../benchmarks/2026-10-24-m3-sensitivity-haiku/report.md) | reported | Plain harness scoreboards & cost | Inventory only |
| 2026-11-03 | [2026-10-24-m3-heldout](../benchmarks/2026-10-24-m3-heldout/report.md) | reported | Plain harness scoreboards & cost | Inventory only |
| 2026-11-03 | [2026-10-24-gbrain-arm](../benchmarks/2026-10-24-gbrain-arm/report.md) | reported | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-23-m2-pilot](../benchmarks/2026-10-23-m2-pilot/report.md) | reported | Plain harness scoreboards & cost | Inventory only |
| 2026-11-02 | [2026-11-01-tool-discipline-start](../benchmarks/2026-11-01-tool-discipline-start/report.md) | reported | Code review & workflow compliance | Inventory only |
| 2026-10-31 | [2026-10-30-gstack-native-pilot](../benchmarks/2026-10-30-gstack-native-pilot/PREREGISTRATION.md) | plan only | Code review & workflow compliance | Inventory only |
| 2026-10-28 | [2026-10-27-gbrain-memory-fix](../benchmarks/2026-10-27-gbrain-memory-fix/PREREGISTRATION.md) | superseded | Memory, notes & owner attribution | Inventory only |
| 2026-10-22 | [2026-10-22-m0-smoke](../benchmarks/2026-10-22-m0-smoke/PREREGISTRATION.md) | plan only | Benchmark calibration, canaries & tooling | Inventory only |

## All 15 standalone findings files (newest first)

| Date | Finding file | Type | Summary | Journal note |
|---|---|---|---|---|
| 2026-11-09 | [findings/where-agents-fail/README.md](../../findings/where-agents-fail/README.md) | Topic page | Agents fail most by answering from the wrong conversation, and an unscoped brain returns unauthorized records | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-09 | [findings/2026-11-09-state-machine-prompt-pilots.md](../../findings/2026-11-09-state-machine-prompt-pilots.md) | Guest pilot | Implicit state-machines prompt vs find-the-bugs and model checking (guest finding from gstack-evals) | Legacy / guest only |
| 2026-11-09 | [findings/2026-11-09-fable-5-2-coding.md](../../findings/2026-11-09-fable-5-2-coding.md) | Claim file | Claude Fable 5.2 vs Fable 5.1 and Opus 5.5 on coding tasks in Claude Code 2.1.312 | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-08 | [findings/shared-brain-access/addendum-details.md](../../findings/shared-brain-access/addendum-details.md) | Topic addendum | Shared brain access: details | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-08 | [findings/shared-brain-access/README.md](../../findings/shared-brain-access/README.md) | Topic page | A shared brain needs reader labels and per-person keys, or gbrain's refusal | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-08 | [findings/rule-placement/addendum-details.md](../../findings/rule-placement/addendum-details.md) | Topic addendum | Rule placement: details and per-route breakdowns | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-08 | [findings/rule-placement/README.md](../../findings/rule-placement/README.md) | Topic page | Where to put a rule so an agent follows it | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-08 | [findings/prompt-cuts/addendum-details.md](../../findings/prompt-cuts/addendum-details.md) | Topic addendum | Prompt cuts: details | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-08 | [findings/prompt-cuts/README.md](../../findings/prompt-cuts/README.md) | Topic page | Test prompt cuts on tasks the agent can fail | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-08 | [findings/harness-cost/addendum-details.md](../../findings/harness-cost/addendum-details.md) | Topic addendum | Harness cost: details and cache-write breakdown | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-08 | [findings/harness-cost/README.md](../../findings/harness-cost/README.md) | Topic page | With the model fixed, harnesses differ on cost more than on pass rate | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-02 | [findings/2026-11-02-opus-gstack-steps-not-followed.md](../../findings/2026-11-02-opus-gstack-steps-not-followed.md) | Claim file | Opus 5.5 loaded gstack skills but followed 0/46 steps; Edit hook bypassed via Bash 40 times | [Note](2026-11-02-opus-gstack-steps-not-followed.md) |
| 2026-11-01 | [findings/2026-11-01-untold-gbrain-unused.md](../../findings/2026-11-01-untold-gbrain-unused.md) | Legacy claim file | Sonnet/Haiku only: unmentioned gbrain MCP called in only 4/799 trials | Legacy / guest only |
| 2026-11-01 | [findings/2026-11-01-model-vs-harness.md](../../findings/2026-11-01-model-vs-harness.md) | Legacy claim file | Sonnet/Haiku only: OpenClaw, Hermes, and QM showed no detectable pass gap on v0.1 held-out | Legacy / guest only |
| 2026-11-01 | [findings/2026-11-01-gbrain-first-no-pass-lift.md](../../findings/2026-11-01-gbrain-first-no-pass-lift.md) | Legacy claim file | Sonnet/Haiku only: brain-first instruction got gbrain used with no detectable pass lift | Legacy / guest only |
