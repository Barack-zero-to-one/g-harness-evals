# Research Journal: Browse by Harness & Version

[Journal Hub](README.md) · [By Date](by-date.md) · [By Exact Model](by-model.md) · [By Harness & Version](by-harness.md) · [By Research Question](by-question.md) · [Note Template](TEMPLATE.md)

> **Sister Research Journal:** This journal covers **agent harnesses, models, memory, context,**
> **and add-ons (model held fixed)** in `garrytan/g-harness-evals`. For **workflow skills,**
> **code-review prompts, and skill ablations**, see the [garrytan/gstack-evals Research Journal](https://github.com/garrytan/gstack-evals/blob/main/docs/research-journal/README.md)
> ([README overview](https://github.com/garrytan/gstack-evals#research-journal)). Cross-repo themes
> are linked here only after public results are frozen and published.

Harness behavior changes sharply across patch releases (for example, OpenClaw `2026.10.6` vs `2026.12.10`
eliminated container memory crashes on GPT-6.3 Astra, and Claude Code `2.1.322` stopped logging
`unrecognized_model` / 167K compactions on Fable 5.2, though cross-date pass-rate shifts remained
descriptive and uncredited to the fix). Every benchmark folder is indexed below by exact pinned version
where committed, with named unversioned harnesses and unpinned legacy folders separated explicitly.

## Pi

### `Pi 1.5.2` (2 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-30 | [2026-11-mcp-at-scale](../benchmarks/2026-11-mcp-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-28 | [2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |

### `Pi 1.5.0` (12 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-23 | [2026-12-frontier-hard-bugs](../benchmarks/2026-12-frontier-hard-bugs/PREREGISTRATION.md) | Inventory only |
| 2026-12-22 | [2026-12-frontier-job-fit](../benchmarks/2026-12-frontier-job-fit/PREREGISTRATION.md) | Inventory only |
| 2026-12-14 | [2026-12-opus-stop-gate-52](../benchmarks/2026-12-opus-stop-gate-52/report.md) | [Note](2026-12-14-opus-stop-gate-52.md) |
| 2026-12-13 | [2026-12-ideal-harness-v2](../benchmarks/2026-12-ideal-harness-v2/report.md) | [Note](2026-12-13-ideal-harness-v2.md) |
| 2026-12-12 | [2026-12-gpt-6.3-astra-scoreboard](../benchmarks/2026-12-gpt-6.3-astra-scoreboard/report.md) | [Note](2026-12-12-gpt-6.3-astra-scoreboard.md) |
| 2026-12-08 | [2026-12-gemini-neon-scoreboard](../benchmarks/2026-12-gemini-neon-scoreboard/report.md) | [Note](2026-12-08-gemini-neon-scoreboard.md) |
| 2026-11-29 | [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-28 | [2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-09-particle-swap](../benchmarks/2026-11-09-particle-swap/report.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-07-frontier-harness](../benchmarks/2026-11-07-frontier-harness/report.md) | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-18 | [2026-11-10-gstack-delivery](../benchmarks/2026-11-10-gstack-delivery/results/README.md) | Inventory only |

## Claude Code

### `Claude Code 2.1.328` (2 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-30 | [2026-11-mcp-at-scale](../benchmarks/2026-11-mcp-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-28 | [2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |

### `Claude Code 2.1.322` (5 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-11 | [2026-12-always-on-engineer-w3](../benchmarks/2026-12-always-on-engineer-w3/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-08 | [2026-12-always-on-engineer-w2](../benchmarks/2026-12-always-on-engineer-w2/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-04 | [2026-12-always-on-engineer](../benchmarks/2026-12-always-on-engineer/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-16 | [2026-11-14-fable-diagnosis](../benchmarks/2026-11-14-fable-diagnosis/report.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-12 | [2026-11-12-fable-5-2-coding-cc322](../benchmarks/2026-11-12-fable-5-2-coding-cc322/report.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |

### `Claude Code 2.1.312` (29 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-22 | [2026-12-frontier-job-fit](../benchmarks/2026-12-frontier-job-fit/PREREGISTRATION.md) | Inventory only |
| 2026-12-07 | [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) | [Note](2026-12-07-review-proven-bugs.md) |
| 2026-12-03 | [2026-12-return-to-project](../benchmarks/2026-12-return-to-project/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-02 | [2026-11-10-gstack-skill-ablation](../benchmarks/2026-11-10-gstack-skill-ablation/results/README.md) | Inventory only |
| 2026-12-02 | [2026-11-03-investigate-gate](../benchmarks/2026-11-03-investigate-gate/report.md) | [Note](2026-11-02-opus-gstack-steps-not-followed.md) |
| 2026-12-02 | [2026-11-01-opus-gstack-follow](../benchmarks/2026-11-01-opus-gstack-follow/report.md) | [Note](2026-11-02-opus-gstack-steps-not-followed.md) |
| 2026-12-02 | [2026-10-30-laneb-tb2-replication](../benchmarks/2026-10-30-laneb-tb2-replication/PREREGISTRATION.md) | Inventory only |
| 2026-11-29 | [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-28 | [2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-27 | [2026-11-24-gbrain-first-wow](../benchmarks/2026-11-24-gbrain-first-wow/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-08-skill-resolver](../benchmarks/2026-11-08-skill-resolver/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-25 | [2026-11-07-frontier-harness](../benchmarks/2026-11-07-frontier-harness/report.md) | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-24 | [2026-11-20-h10-rule-placement-rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-23 | [2026-11-21-shared-brain-access](../benchmarks/2026-11-21-shared-brain-access/report.md) | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-22 | [2026-11-17-gbrain-install](../benchmarks/2026-11-17-gbrain-install/results/README.md) | Inventory only |
| 2026-11-19 | [2026-11-09-regression-canary](../benchmarks/2026-11-09-regression-canary/report.md) | Inventory only |
| 2026-11-18 | [2026-11-10-gstack-delivery](../benchmarks/2026-11-10-gstack-delivery/results/README.md) | Inventory only |
| 2026-11-15 | [2026-11-14-shared-bot-scope](../benchmarks/2026-11-14-shared-bot-scope/report.md) | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-11 | [2026-11-09-fable-5-2-coding](../benchmarks/2026-11-09-fable-5-2-coding/report.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-08 | [2026-11-07-h10-instruction-placement](../benchmarks/2026-11-07-h10-instruction-placement/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-08 | [2026-11-06-prompt-archaeology-joint](../benchmarks/2026-11-06-prompt-archaeology-joint/report.md) | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-07 | [2026-11-06-harness-zero-h2h](../benchmarks/2026-11-06-harness-zero-h2h/report.md) | Inventory only |
| 2026-11-07 | [2026-11-01-waterfall-frontier](../benchmarks/2026-11-01-waterfall-frontier/report.md) | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-06 | [2026-11-01-prompt-archaeology](../benchmarks/2026-11-01-prompt-archaeology/report.md) | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-05 | [2026-11-04-matrix-mu](../benchmarks/2026-11-04-matrix-mu/report.md) | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-04 | [2026-11-01-installer-cc-codex](../benchmarks/2026-11-01-installer-cc-codex/report.md) | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-03 | [2026-10-30-host-harness-pilot](../benchmarks/2026-10-30-host-harness-pilot/report.md) | Inventory only |
| 2026-10-31 | [2026-10-30-gstack-native-pilot](../benchmarks/2026-10-30-gstack-native-pilot/PREREGISTRATION.md) | Inventory only |

## Codex

### `Codex 0.172.0` (2 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-07 | [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) | [Note](2026-12-07-review-proven-bugs.md) |
| 2026-12-04 | [2026-12-always-on-engineer](../benchmarks/2026-12-always-on-engineer/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `Codex 0.171.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-28 | [2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |

### `Codex 0.170.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-30 | [2026-11-mcp-at-scale](../benchmarks/2026-11-mcp-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |

### `Codex 0.165.0` (24 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-22 | [2026-12-frontier-job-fit](../benchmarks/2026-12-frontier-job-fit/PREREGISTRATION.md) | Inventory only |
| 2026-12-13 | [2026-12-openclaw-2026-12-10-astra](../benchmarks/2026-12-openclaw-2026-12-10-astra/report.md) | [Note](2026-12-13-openclaw-2026-12-10-astra.md) |
| 2026-12-12 | [2026-12-gpt-6.3-astra-scoreboard](../benchmarks/2026-12-gpt-6.3-astra-scoreboard/report.md) | [Note](2026-12-12-gpt-6.3-astra-scoreboard.md) |
| 2026-12-03 | [2026-12-return-to-project](../benchmarks/2026-12-return-to-project/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-02 | [2026-11-10-gstack-skill-ablation](../benchmarks/2026-11-10-gstack-skill-ablation/results/README.md) | Inventory only |
| 2026-11-29 | [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-27 | [2026-11-24-gbrain-first-wow](../benchmarks/2026-11-24-gbrain-first-wow/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-08-skill-resolver](../benchmarks/2026-11-08-skill-resolver/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-25 | [2026-11-07-frontier-harness](../benchmarks/2026-11-07-frontier-harness/report.md) | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-24 | [2026-11-20-h10-rule-placement-rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-23 | [2026-11-21-shared-brain-access](../benchmarks/2026-11-21-shared-brain-access/report.md) | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-22 | [2026-11-17-gbrain-install](../benchmarks/2026-11-17-gbrain-install/results/README.md) | Inventory only |
| 2026-11-19 | [2026-11-09-regression-canary](../benchmarks/2026-11-09-regression-canary/report.md) | Inventory only |
| 2026-11-18 | [2026-11-10-gstack-delivery](../benchmarks/2026-11-10-gstack-delivery/results/README.md) | Inventory only |
| 2026-11-15 | [2026-11-14-shared-bot-scope](../benchmarks/2026-11-14-shared-bot-scope/report.md) | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-08 | [2026-11-07-h10-instruction-placement](../benchmarks/2026-11-07-h10-instruction-placement/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-08 | [2026-11-06-prompt-archaeology-joint](../benchmarks/2026-11-06-prompt-archaeology-joint/report.md) | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-07 | [2026-11-06-harness-zero-h2h](../benchmarks/2026-11-06-harness-zero-h2h/report.md) | Inventory only |
| 2026-11-07 | [2026-11-01-waterfall-frontier](../benchmarks/2026-11-01-waterfall-frontier/report.md) | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-06 | [2026-11-01-prompt-archaeology](../benchmarks/2026-11-01-prompt-archaeology/report.md) | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-05 | [2026-11-04-matrix-mu](../benchmarks/2026-11-04-matrix-mu/report.md) | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-04 | [2026-11-01-installer-cc-codex](../benchmarks/2026-11-01-installer-cc-codex/report.md) | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-03 | [2026-10-30-host-harness-pilot](../benchmarks/2026-10-30-host-harness-pilot/report.md) | Inventory only |

## OpenClaw

### `OpenClaw 2026.12.10` (2 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-22 | [2026-12-frontier-job-fit](../benchmarks/2026-12-frontier-job-fit/PREREGISTRATION.md) | Inventory only |
| 2026-12-13 | [2026-12-openclaw-2026-12-10-astra](../benchmarks/2026-12-openclaw-2026-12-10-astra/report.md) | [Note](2026-12-13-openclaw-2026-12-10-astra.md) |

### `OpenClaw 2026.11.12` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-07 | [2026-11-30-context-folding](../benchmarks/2026-11-30-context-folding/report.md) | [Note](2026-12-04-context-folding.md) |

### `OpenClaw 2026.11.5` (2 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-30 | [2026-11-mcp-at-scale](../benchmarks/2026-11-mcp-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-28 | [2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |

### `OpenClaw 2026.10.6` (30 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-12 | [2026-12-gpt-6.3-astra-scoreboard](../benchmarks/2026-12-gpt-6.3-astra-scoreboard/report.md) | [Note](2026-12-12-gpt-6.3-astra-scoreboard.md) |
| 2026-12-08 | [2026-12-gemini-neon-scoreboard](../benchmarks/2026-12-gemini-neon-scoreboard/report.md) | [Note](2026-12-08-gemini-neon-scoreboard.md) |
| 2026-11-29 | [2026-11-26-gstack-cheap-model](../benchmarks/2026-11-26-gstack-cheap-model/report.md) | Inventory only |
| 2026-11-28 | [2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-09-particle-swap](../benchmarks/2026-11-09-particle-swap/report.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-08-skill-resolver](../benchmarks/2026-11-08-skill-resolver/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-25 | [2026-11-07-frontier-harness](../benchmarks/2026-11-07-frontier-harness/report.md) | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-24 | [2026-11-20-h10-rule-placement-rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-23 | [2026-11-21-shared-brain-access](../benchmarks/2026-11-21-shared-brain-access/report.md) | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-22 | [2026-11-17-gbrain-install](../benchmarks/2026-11-17-gbrain-install/results/README.md) | Inventory only |
| 2026-11-18 | [2026-11-10-gstack-delivery](../benchmarks/2026-11-10-gstack-delivery/results/README.md) | Inventory only |
| 2026-11-15 | [2026-11-14-shared-bot-scope](../benchmarks/2026-11-14-shared-bot-scope/report.md) | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-08 | [2026-11-07-h10-instruction-placement](../benchmarks/2026-11-07-h10-instruction-placement/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-08 | [2026-11-06-prompt-archaeology-joint](../benchmarks/2026-11-06-prompt-archaeology-joint/report.md) | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-07 | [2026-11-06-harness-zero-h2h](../benchmarks/2026-11-06-harness-zero-h2h/report.md) | Inventory only |
| 2026-11-07 | [2026-11-01-waterfall-frontier](../benchmarks/2026-11-01-waterfall-frontier/report.md) | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-06 | [2026-11-01-replicate-validation](../benchmarks/2026-11-01-replicate-validation/report.md) | Inventory only |
| 2026-11-06 | [2026-11-01-prompt-archaeology](../benchmarks/2026-11-01-prompt-archaeology/report.md) | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-05 | [2026-11-04-matrix-mu](../benchmarks/2026-11-04-matrix-mu/report.md) | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-03 | [2026-10-31-v03-opus-dev](../benchmarks/2026-10-31-v03-opus-dev/report.md) | Inventory only |
| 2026-11-03 | [2026-10-31-anatomy-instruction-route](../benchmarks/2026-10-31-anatomy-instruction-route/report.md) | Inventory only |
| 2026-11-03 | [2026-10-30-v03-ar-reread](../benchmarks/2026-10-30-v03-ar-reread/report.md) | Inventory only |
| 2026-11-03 | [2026-10-30-host-harness-pilot](../benchmarks/2026-10-30-host-harness-pilot/report.md) | Inventory only |
| 2026-11-03 | [2026-10-29-v03-pilot](../benchmarks/2026-10-29-v03-pilot/report.md) | Inventory only |
| 2026-11-03 | [2026-10-29-v03-installer-dev](../benchmarks/2026-10-29-v03-installer-dev/report.md) | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-ladder](../benchmarks/2026-10-25-gbrain-ladder/report.md) | Inventory only |
| 2026-11-03 | [2026-10-24-m3-heldout](../benchmarks/2026-10-24-m3-heldout/report.md) | Inventory only |
| 2026-11-03 | [2026-10-23-m2-pilot](../benchmarks/2026-10-23-m2-pilot/report.md) | Inventory only |
| 2026-11-02 | [2026-11-01-tool-discipline-start](../benchmarks/2026-11-01-tool-discipline-start/report.md) | Inventory only |

## Hermes Agent

### `Hermes Agent v0.23.2` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-28 | [2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |

### `Hermes Agent v0.23.1` (3 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-12 | [2026-12-gpt-6.3-astra-scoreboard](../benchmarks/2026-12-gpt-6.3-astra-scoreboard/report.md) | [Note](2026-12-12-gpt-6.3-astra-scoreboard.md) |
| 2026-12-08 | [2026-12-gemini-neon-scoreboard](../benchmarks/2026-12-gemini-neon-scoreboard/report.md) | [Note](2026-12-08-gemini-neon-scoreboard.md) |
| 2026-11-29 | [2026-11-26-gstack-cheap-model](../benchmarks/2026-11-26-gstack-cheap-model/report.md) | Inventory only |

### `Hermes Agent v2026.9.24` (28 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-30 | [2026-11-mcp-at-scale](../benchmarks/2026-11-mcp-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-29 | [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-28 | [2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-09-particle-swap](../benchmarks/2026-11-09-particle-swap/report.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-08-skill-resolver](../benchmarks/2026-11-08-skill-resolver/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-25 | [2026-11-07-frontier-harness](../benchmarks/2026-11-07-frontier-harness/report.md) | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-24 | [2026-11-20-h10-rule-placement-rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-23 | [2026-11-21-shared-brain-access](../benchmarks/2026-11-21-shared-brain-access/report.md) | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-22 | [2026-11-17-gbrain-install](../benchmarks/2026-11-17-gbrain-install/results/README.md) | Inventory only |
| 2026-11-19 | [2026-11-09-regression-canary](../benchmarks/2026-11-09-regression-canary/report.md) | Inventory only |
| 2026-11-18 | [2026-11-10-gstack-delivery](../benchmarks/2026-11-10-gstack-delivery/results/README.md) | Inventory only |
| 2026-11-15 | [2026-11-14-shared-bot-scope](../benchmarks/2026-11-14-shared-bot-scope/report.md) | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-08 | [2026-11-07-h10-instruction-placement](../benchmarks/2026-11-07-h10-instruction-placement/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-07 | [2026-11-06-harness-zero-h2h](../benchmarks/2026-11-06-harness-zero-h2h/report.md) | Inventory only |
| 2026-11-07 | [2026-11-01-waterfall-frontier](../benchmarks/2026-11-01-waterfall-frontier/report.md) | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-06 | [2026-11-01-prompt-archaeology](../benchmarks/2026-11-01-prompt-archaeology/report.md) | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-05 | [2026-11-04-matrix-mu](../benchmarks/2026-11-04-matrix-mu/report.md) | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-03 | [2026-10-31-v03-opus-dev](../benchmarks/2026-10-31-v03-opus-dev/report.md) | Inventory only |
| 2026-11-03 | [2026-10-31-anatomy-instruction-route](../benchmarks/2026-10-31-anatomy-instruction-route/report.md) | Inventory only |
| 2026-11-03 | [2026-10-30-v03-ar-reread](../benchmarks/2026-10-30-v03-ar-reread/report.md) | Inventory only |
| 2026-11-03 | [2026-10-30-host-harness-pilot](../benchmarks/2026-10-30-host-harness-pilot/report.md) | Inventory only |
| 2026-11-03 | [2026-10-29-v03-pilot](../benchmarks/2026-10-29-v03-pilot/report.md) | Inventory only |
| 2026-11-03 | [2026-10-29-v03-installer-dev](../benchmarks/2026-10-29-v03-installer-dev/report.md) | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-ladder](../benchmarks/2026-10-25-gbrain-ladder/report.md) | Inventory only |
| 2026-11-03 | [2026-10-24-m3-heldout](../benchmarks/2026-10-24-m3-heldout/report.md) | Inventory only |
| 2026-11-03 | [2026-10-23-m2-pilot](../benchmarks/2026-10-23-m2-pilot/report.md) | Inventory only |
| 2026-11-02 | [2026-11-01-tool-discipline-start](../benchmarks/2026-11-01-tool-discipline-start/report.md) | Inventory only |

## QM

### `QM main@cca4ad07` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-13 | [2026-12-openclaw-2026-12-10-astra](../benchmarks/2026-12-openclaw-2026-12-10-astra/report.md) | [Note](2026-12-13-openclaw-2026-12-10-astra.md) |

### `QM main@85740a70` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-12 | [2026-12-gpt-6.3-astra-scoreboard](../benchmarks/2026-12-gpt-6.3-astra-scoreboard/report.md) | [Note](2026-12-12-gpt-6.3-astra-scoreboard.md) |

### `QM main@bb78521e` (2 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-07 | [2026-12-05-always-on-week-qm](../benchmarks/2026-12-05-always-on-week-qm/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-06 | [2026-12-06-owner-identity-b2](../benchmarks/2026-12-06-owner-identity-b2/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `QM main@9d29fb46cdbc` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-04 | [2026-12-always-on-engineer](../benchmarks/2026-12-always-on-engineer/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `QM main@d700336b` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-03 | [2026-12-return-to-project](../benchmarks/2026-12-return-to-project/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `QM main@d7278e4c` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-27 | [2026-11-24-gbrain-first-wow](../benchmarks/2026-11-24-gbrain-first-wow/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `QM main@8dd67953` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-28 | [2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |

### `QM main@77024e79` (5 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-07 | [2026-12-05-always-on-week-qm](../benchmarks/2026-12-05-always-on-week-qm/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-30 | [2026-11-mcp-at-scale](../benchmarks/2026-11-mcp-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-28 | [2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-24 | [2026-11-22-always-on-week](../benchmarks/2026-11-22-always-on-week/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-24 | [2026-11-20-h10-rule-placement-rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |

### `QM main@7689355c` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-02 | [2026-11-21-owner-identity](../benchmarks/2026-11-21-owner-identity/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `QM main@90e4ced7` (2 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-30 | [2026-11-06-qm-s1-edition](../benchmarks/2026-11-06-qm-s1-edition/correction/README.md) | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-25 | [2026-11-08-skill-resolver](../benchmarks/2026-11-08-skill-resolver/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |

### `QM main@b6786d67` (5 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-07 | [2026-11-06-harness-zero-h2h](../benchmarks/2026-11-06-harness-zero-h2h/report.md) | Inventory only |
| 2026-11-07 | [2026-11-01-waterfall-frontier](../benchmarks/2026-11-01-waterfall-frontier/report.md) | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-06 | [2026-11-03-qm-s1-gstack-probe](../benchmarks/2026-11-03-qm-s1-gstack-probe/report.md) | Inventory only |
| 2026-11-06 | [2026-11-03-qm-c4-told-live](../benchmarks/2026-11-03-qm-c4-told-live/report.md) | Inventory only |
| 2026-11-05 | [2026-11-04-matrix-mu](../benchmarks/2026-11-04-matrix-mu/report.md) | [Note](2026-11-07-frontier-harness.md) |

### `QM main@7417aa2a` (4 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-03 | [2026-10-29-v03-pilot](../benchmarks/2026-10-29-v03-pilot/report.md) | Inventory only |
| 2026-11-03 | [2026-10-25-qm-probes-qp07](../benchmarks/2026-10-25-qm-probes-qp07/report.md) | Inventory only |
| 2026-11-03 | [2026-10-25-qm-probes](../benchmarks/2026-10-25-qm-probes/report.md) | Inventory only |
| 2026-11-03 | [2026-10-25-qm-inner-harness](../benchmarks/2026-10-25-qm-inner-harness/report.md) | Inventory only |

## Gemini CLI, Grok Build & Muse Code

### `Gemini CLI 0.68.0` (5 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-22 | [2026-12-frontier-job-fit](../benchmarks/2026-12-frontier-job-fit/PREREGISTRATION.md) | Inventory only |
| 2026-12-11 | [2026-12-always-on-engineer-w3](../benchmarks/2026-12-always-on-engineer-w3/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-08 | [2026-12-gemini-neon-scoreboard](../benchmarks/2026-12-gemini-neon-scoreboard/report.md) | [Note](2026-12-08-gemini-neon-scoreboard.md) |
| 2026-12-08 | [2026-12-always-on-engineer-w2](../benchmarks/2026-12-always-on-engineer-w2/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |

### `Grok Build 1.0.77` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |

### `Muse Code 1.4.20` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | [Note](2026-11-16-frontier-shootout-and-fable.md) |

## Custom Benchmark Harnesses (Harness Zero, simplify-278121, execution-memory)

### `simplify-278121 reconciler (a9fcf607f7cd)` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-14 | [2026-12-simplify-278121](../benchmarks/2026-12-simplify-278121/report.md) | [Note](2026-12-14-simplify-278121.md) |

### `execution-memory harness (e22d513d0109)` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-14 | [2026-12-execution-memory](../benchmarks/2026-12-execution-memory/report.md) | [Note](2026-12-14-execution-memory.md) |

### `Harness Zero (6aab4a298dbe)` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-02 | [2026-11-10-harness-zero-h2h-recall-rerun](../benchmarks/2026-11-10-harness-zero-h2h-recall-rerun/report.md) | Inventory only |

### `Harness Zero (9ca8a39f19)` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-07 | [2026-11-06-harness-zero-h2h](../benchmarks/2026-11-06-harness-zero-h2h/report.md) | Inventory only |

### `Harness Zero (e3eee2c6ac13)` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-06 | [2026-10-31-harness-zero-select](../benchmarks/2026-10-31-harness-zero-select/report.md) | Inventory only |

## Add-on: gbrain (exact version or commit pins)

### `gbrain #11746@7da23de9c1c3` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-14 | [2026-12-execution-memory](../benchmarks/2026-12-execution-memory/report.md) | [Note](2026-12-14-execution-memory.md) |

### `gbrain v0.60.832.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-11 | [2026-12-always-on-engineer-w3](../benchmarks/2026-12-always-on-engineer-w3/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `gbrain v0.60.809.0` (2 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-08 | [2026-12-always-on-engineer-w2](../benchmarks/2026-12-always-on-engineer-w2/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-06 | [2026-12-06-owner-identity-b2](../benchmarks/2026-12-06-owner-identity-b2/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `gbrain v0.60.798.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-04 | [2026-12-always-on-engineer](../benchmarks/2026-12-always-on-engineer/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `gbrain v0.60.791.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-03 | [2026-12-return-to-project](../benchmarks/2026-12-return-to-project/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `gbrain v0.60.782.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-02 | [2026-11-21-owner-identity](../benchmarks/2026-11-21-owner-identity/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `gbrain v0.60.781.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-28 | [2026-12-c2-standing-rules](../benchmarks/2026-12-c2-standing-rules/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `gbrain v0.60.774.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-27 | [2026-11-24-gbrain-first-wow](../benchmarks/2026-11-24-gbrain-first-wow/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `gbrain v0.60.766.0` (2 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-29 | [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-24 | [2026-11-20-h10-rule-placement-rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |

### `gbrain v0.60.764.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-26 | [2026-11-09-gbrain-access-leaks](../benchmarks/2026-11-09-gbrain-access-leaks/report.md) | [Note](2026-11-09-gbrain-access-leaks.md) |

### `gbrain v0.60.763.0` (3 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-07 | [2026-12-05-always-on-week-qm](../benchmarks/2026-12-05-always-on-week-qm/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-30 | [2026-11-mcp-at-scale](../benchmarks/2026-11-mcp-at-scale/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-24 | [2026-11-22-always-on-week](../benchmarks/2026-11-22-always-on-week/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `gbrain v0.60.761.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-23 | [2026-11-21-shared-brain-access](../benchmarks/2026-11-21-shared-brain-access/report.md) | [Note](2026-11-09-gbrain-access-leaks.md) |

### `gbrain v0.60.734.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-22 | [2026-11-17-gbrain-install](../benchmarks/2026-11-17-gbrain-install/results/README.md) | Inventory only |

### `gbrain v0.60.717.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-15 | [2026-11-14-shared-bot-scope](../benchmarks/2026-11-14-shared-bot-scope/report.md) | [Note](2026-11-09-gbrain-access-leaks.md) |

### `gbrain v0.60.633.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-25 | [2026-11-08-skill-resolver](../benchmarks/2026-11-08-skill-resolver/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |

### `gbrain v0.60.613.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-19 | [2026-11-09-regression-canary](../benchmarks/2026-11-09-regression-canary/report.md) | Inventory only |

### `gbrain v0.60.593.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-19 | [2026-11-09-regression-canary](../benchmarks/2026-11-09-regression-canary/report.md) | Inventory only |

### `gbrain v0.60.555.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-06 | [2026-11-03-qm-c4-told-live](../benchmarks/2026-11-03-qm-c4-told-live/report.md) | Inventory only |

### `gbrain v0.60.554.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-04 | [2026-11-01-installer-cc-codex](../benchmarks/2026-11-01-installer-cc-codex/report.md) | [Note](2026-11-09-gbrain-access-leaks.md) |

### `gbrain v0.60.547.0` (8 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-08 | [2026-11-07-h10-instruction-placement](../benchmarks/2026-11-07-h10-instruction-placement/report.md) | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-07 | [2026-11-06-harness-zero-h2h](../benchmarks/2026-11-06-harness-zero-h2h/report.md) | Inventory only |
| 2026-11-07 | [2026-11-02-v04-cal-r1](../benchmarks/2026-11-02-v04-cal-r1/report.md) | Inventory only |
| 2026-11-06 | [2026-11-02-v04-transfer](../benchmarks/2026-11-02-v04-transfer/PREREGISTRATION.md) | Inventory only |
| 2026-11-06 | [2026-11-02-v04-frozen-dev](../benchmarks/2026-11-02-v04-frozen-dev/PREREGISTRATION.md) | Inventory only |
| 2026-11-06 | [2026-11-02-v04-cal-r4](../benchmarks/2026-11-02-v04-cal-r4/PREREGISTRATION.md) | Inventory only |
| 2026-11-06 | [2026-11-02-v04-cal-r3](../benchmarks/2026-11-02-v04-cal-r3/PREREGISTRATION.md) | Inventory only |
| 2026-11-06 | [2026-11-02-v04-cal-r2](../benchmarks/2026-11-02-v04-cal-r2/PREREGISTRATION.md) | Inventory only |

### `gbrain v0.60.522.0` (2 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-03 | [2026-10-31-v03-opus-dev](../benchmarks/2026-10-31-v03-opus-dev/report.md) | Inventory only |
| 2026-11-03 | [2026-10-30-v03-ar-reread](../benchmarks/2026-10-30-v03-ar-reread/report.md) | Inventory only |

### `gbrain v0.60.505.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-03 | [2026-10-31-anatomy-instruction-route](../benchmarks/2026-10-31-anatomy-instruction-route/report.md) | Inventory only |

### `gbrain v0.60.498.0` (2 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-03 | [2026-10-30-host-harness-pilot](../benchmarks/2026-10-30-host-harness-pilot/report.md) | Inventory only |
| 2026-11-03 | [2026-10-29-v03-installer-dev](../benchmarks/2026-10-29-v03-installer-dev/report.md) | Inventory only |

### `gbrain v0.60.483.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-03 | [2026-10-29-v03-pilot](../benchmarks/2026-10-29-v03-pilot/report.md) | Inventory only |

### `gbrain v0.60.472.0` (2 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-03 | [2026-10-28-gbrain-memory-fix-b](../benchmarks/2026-10-28-gbrain-memory-fix-b/report.md) | Inventory only |
| 2026-10-28 | [2026-10-27-gbrain-memory-fix](../benchmarks/2026-10-27-gbrain-memory-fix/PREREGISTRATION.md) | Inventory only |

### `gbrain v0.60.465.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-03 | [2026-10-26-gbrain-memory](../benchmarks/2026-10-26-gbrain-memory/report.md) | Inventory only |

### `gbrain v0.60.457.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-03 | [2026-10-25-gbrain-installer-hook](../benchmarks/2026-10-25-gbrain-installer-hook/report.md) | Inventory only |

### `gbrain v0.60.452.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-03 | [2026-10-25-gbrain-scoped](../benchmarks/2026-10-25-gbrain-scoped/report.md) | Inventory only |

### `gbrain v0.60.444.0` (2 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-03 | [2026-10-25-v02-heldout](../benchmarks/2026-10-25-v02-heldout/report.md) | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-installer](../benchmarks/2026-10-25-gbrain-installer/report.md) | Inventory only |

### `gbrain v0.60.431.0` (3 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-03 | [2026-10-25-gbrain-verbs](../benchmarks/2026-10-25-gbrain-verbs/report.md) | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-ladder](../benchmarks/2026-10-25-gbrain-ladder/report.md) | Inventory only |
| 2026-11-03 | [2026-10-25-company-brain](../benchmarks/2026-10-25-company-brain/report.md) | Inventory only |

### `gbrain v0.60.413.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-03 | [2026-10-24-gbrain-arm](../benchmarks/2026-10-24-gbrain-arm/report.md) | Inventory only |

## Add-on: gstack (exact version or commit pins)

### `gstack v1.109.3.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-11 | [2026-12-always-on-engineer-w3](../benchmarks/2026-12-always-on-engineer-w3/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `gstack v1.109.0.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-08 | [2026-12-always-on-engineer-w2](../benchmarks/2026-12-always-on-engineer-w2/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `gstack v1.105.4.0 (72eb8c3b)` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-07 | [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) | [Note](2026-12-07-review-proven-bugs.md) |

### `gstack v1.105.3.0` (2 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-04 | [2026-12-always-on-engineer](../benchmarks/2026-12-always-on-engineer/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-03 | [2026-12-return-to-project](../benchmarks/2026-12-return-to-project/report.md) | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `gstack v1.104.0.0 (e6dd5673)` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-29 | [2026-11-26-gstack-cheap-model](../benchmarks/2026-11-26-gstack-cheap-model/report.md) | Inventory only |

### `gstack v1.99.3.0 (1d3c63c5)` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-25 | [2026-11-review-real-bugs](../benchmarks/2026-11-review-real-bugs/report.md) | [Note](2026-12-07-review-proven-bugs.md) |

### `gstack v1.98.0.0 (68b1d056 / 91009308)` (3 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-02 | [2026-11-10-gstack-skill-ablation](../benchmarks/2026-11-10-gstack-skill-ablation/results/README.md) | Inventory only |
| 2026-11-19 | [2026-11-09-regression-canary](../benchmarks/2026-11-09-regression-canary/report.md) | Inventory only |
| 2026-11-18 | [2026-11-10-gstack-delivery](../benchmarks/2026-11-10-gstack-delivery/results/README.md) | Inventory only |

### `gstack v1.97.0.0 (e75a69c9)` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-19 | [2026-11-09-regression-canary](../benchmarks/2026-11-09-regression-canary/report.md) | Inventory only |

### `gstack v1.92.22.0 / v1.92.14.0` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-02 | [2026-11-01-tool-discipline-start](../benchmarks/2026-11-01-tool-discipline-start/report.md) | Inventory only |

### `gstack 6cf00aee (QM edition)` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-30 | [2026-11-06-qm-s1-edition](../benchmarks/2026-11-06-qm-s1-edition/correction/README.md) | [Note](2026-11-06-qm-s1-edition.md) |

### `gstack 21277291c (router)` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-11-06 | [2026-11-03-qm-s1-gstack-probe](../benchmarks/2026-11-03-qm-s1-gstack-probe/report.md) | Inventory only |

### `gstack 04f80459 (/investigate gate)` (1 study)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-02 | [2026-11-03-investigate-gate](../benchmarks/2026-11-03-investigate-gate/report.md) | [Note](2026-11-02-opus-gstack-steps-not-followed.md) |

### `gstack 61e201ec (Lane B pack)` (3 studys)

| Date | Study folder | Journal note |
|---|---|---|
| 2026-12-02 | [2026-11-01-opus-gstack-follow](../benchmarks/2026-11-01-opus-gstack-follow/report.md) | [Note](2026-11-02-opus-gstack-steps-not-followed.md) |
| 2026-12-02 | [2026-10-30-laneb-tb2-replication](../benchmarks/2026-10-30-laneb-tb2-replication/PREREGISTRATION.md) | Inventory only |
| 2026-10-31 | [2026-10-30-gstack-native-pilot](../benchmarks/2026-10-30-gstack-native-pilot/PREREGISTRATION.md) | Inventory only |

## Named harnesses without CLI semver stamp

These folders ran a named harness that did not carry a separate CLI semver string in its report header:

| Harness | Date | Study folder | Note |
|---|---|---|---|
| DeepSeek Harness (dsh) | 2026-11-25 | [2026-11-09-particle-swap](../benchmarks/2026-11-09-particle-swap/report.md) | Amendment 1 secondary pool (no CLI semver stamp in report) |
| DeepSeek Harness (dsh) | 2026-11-26 | [2026-11-09-gbrain-access-leaks](../benchmarks/2026-11-09-gbrain-access-leaks/report.md) | Multi-user docker mode (`dsh-sol`; no CLI semver stamp in report) |

## Unpinned host harness version (legacy, 23 folders)

These folders did not record an exact host harness CLI version string in their top-level report or
study plan (many still pinned a `gbrain` or `gstack` release, indexed above and noted here). Treat
their host harness builds as inherited from the repository's image definitions at the run commit.

| Date | Study folder | Pinned add-on / host note | Commit | Journal note |
|---|---|---|---|---|
| 2026-11-28 | [2026-12-c2-standing-rules](../benchmarks/2026-12-c2-standing-rules/report.md) | gbrain v0.60.781.0 | `17b4025` | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-26 | [2026-11-09-gbrain-access-leaks](../benchmarks/2026-11-09-gbrain-access-leaks/report.md) | gbrain v0.60.764.0 | `c10e108` | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-25 | [2026-11-review-real-bugs](../benchmarks/2026-11-review-real-bugs/report.md) | gstack v1.99.3.0 (1d3c63c5) | `7c2c79f` | [Note](2026-12-07-review-proven-bugs.md) |
| 2026-11-07 | [2026-11-02-v04-cal-r1](../benchmarks/2026-11-02-v04-cal-r1/report.md) | gbrain v0.60.547.0 | `9813b33` | Inventory only |
| 2026-11-06 | [2026-11-02-v04-transfer](../benchmarks/2026-11-02-v04-transfer/PREREGISTRATION.md) | gbrain v0.60.547.0 | `37fc58d` | Inventory only |
| 2026-11-06 | [2026-11-02-v04-frozen-dev](../benchmarks/2026-11-02-v04-frozen-dev/PREREGISTRATION.md) | gbrain v0.60.547.0 | `745b20f` | Inventory only |
| 2026-11-06 | [2026-11-02-v04-cal-r4](../benchmarks/2026-11-02-v04-cal-r4/PREREGISTRATION.md) | gbrain v0.60.547.0 | `745b20f` | Inventory only |
| 2026-11-06 | [2026-11-02-v04-cal-r3](../benchmarks/2026-11-02-v04-cal-r3/PREREGISTRATION.md) | gbrain v0.60.547.0 | `745b20f` | Inventory only |
| 2026-11-06 | [2026-11-02-v04-cal-r2](../benchmarks/2026-11-02-v04-cal-r2/PREREGISTRATION.md) | gbrain v0.60.547.0 | `37fc58d` | Inventory only |
| 2026-11-03 | [2026-11-02-qm-brain-native](../benchmarks/2026-11-02-qm-brain-native/PREREGISTRATION.md) | none (legacy) | `94cf424` | Inventory only |
| 2026-11-03 | [2026-10-28-gbrain-memory-fix-b](../benchmarks/2026-10-28-gbrain-memory-fix-b/report.md) | gbrain v0.60.472.0 | `8cdf70a` | Inventory only |
| 2026-11-03 | [2026-10-26-gbrain-memory](../benchmarks/2026-10-26-gbrain-memory/report.md) | gbrain v0.60.465.0 | `8cdf70a` | Inventory only |
| 2026-11-03 | [2026-10-25-v02-pilot](../benchmarks/2026-10-25-v02-pilot/report.md) | none (legacy) | `8cdf70a` | Inventory only |
| 2026-11-03 | [2026-10-25-v02-heldout](../benchmarks/2026-10-25-v02-heldout/report.md) | gbrain v0.60.444.0 | `8cdf70a` | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-verbs](../benchmarks/2026-10-25-gbrain-verbs/report.md) | gbrain v0.60.431.0 | `8cdf70a` | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-scoped](../benchmarks/2026-10-25-gbrain-scoped/report.md) | gbrain v0.60.452.0 | `8cdf70a` | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-installer-hook](../benchmarks/2026-10-25-gbrain-installer-hook/report.md) | gbrain v0.60.457.0 | `8cdf70a` | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-installer](../benchmarks/2026-10-25-gbrain-installer/report.md) | gbrain v0.60.444.0 | `8cdf70a` | Inventory only |
| 2026-11-03 | [2026-10-25-company-brain](../benchmarks/2026-10-25-company-brain/report.md) | gbrain v0.60.431.0 | `8cdf70a` | Inventory only |
| 2026-11-03 | [2026-10-24-m3-sensitivity-haiku](../benchmarks/2026-10-24-m3-sensitivity-haiku/report.md) | none (legacy) | `8cdf70a` | Inventory only |
| 2026-11-03 | [2026-10-24-gbrain-arm](../benchmarks/2026-10-24-gbrain-arm/report.md) | gbrain v0.60.413.0 | `8cdf70a` | Inventory only |
| 2026-10-28 | [2026-10-27-gbrain-memory-fix](../benchmarks/2026-10-27-gbrain-memory-fix/PREREGISTRATION.md) | gbrain v0.60.472.0 | `9806c44` | Inventory only |
| 2026-10-22 | [2026-10-22-m0-smoke](../benchmarks/2026-10-22-m0-smoke/PREREGISTRATION.md) | none (legacy) | `15f6560` | Inventory only |

## Meta-analysis (no new harness execution)

- [2026-11-09-failure-mining](../benchmarks/2026-11-09-failure-mining/report.md): zero new agent trials;
  coded 1,998 failed transcripts from earlier frontier runs ([Note](2026-11-09-gbrain-access-leaks.md)).
