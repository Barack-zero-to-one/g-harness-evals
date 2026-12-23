# Research Journal: Browse by Exact Model & Version

[Journal Hub](README.md) · [By Date](by-date.md) · [By Exact Model](by-model.md) · [By Harness & Version](by-harness.md) · [By Research Question](by-question.md) · [Note Template](TEMPLATE.md)

> **Sister Research Journal:** This journal covers **agent harnesses, models, memory, context,**
> **and add-ons (model held fixed)** in `garrytan/g-harness-evals`. For **workflow skills,**
> **code-review prompts, and skill ablations**, see the [garrytan/gstack-evals Research Journal](https://github.com/garrytan/gstack-evals/blob/main/docs/research-journal/README.md)
> ([README overview](https://github.com/garrytan/gstack-evals#research-journal)). Cross-repo themes
> are linked here only after public results are frozen and published.

Every evaluated model ID is indexed separately across generations (for example, `gpt-6.1-sol` vs `gpt-6.2-sol`, and `gpt-6-astra` vs `gpt-6.3-astra`), extracted strictly from structured run files (`trials.jsonl`, `prereg*.json`, `summary.json`, and verified setup tables, never regex over prose). Observer, judge, labeller, extraction, and housekeeping models are listed in their own section at the end so they are never mixed with evaluated subjects.

## `anthropic:claude-opus-5-6` (2 benchmark folders, 0 journal notes)

*Anthropic Claude Opus 5.6*

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-12-23 | [2026-12-frontier-hard-bugs](../benchmarks/2026-12-frontier-hard-bugs/PREREGISTRATION.md) | prereg-only | Inventory only |
| 2026-12-22 | [2026-12-frontier-job-fit](../benchmarks/2026-12-frontier-job-fit/PREREGISTRATION.md) | prereg-only | Inventory only |

## `anthropic:claude-opus-5-5` (59 benchmark folders, 12 journal notes)

*Anthropic Claude Opus 5.5*

**Canonical journal notes:**
- [2026-12-14-simplify-278121](2026-12-14-simplify-278121.md)
- [2026-12-14-opus-stop-gate-52](2026-12-14-opus-stop-gate-52.md)
- [2026-12-14-execution-memory](2026-12-14-execution-memory.md)
- [2026-12-13-ideal-harness-v2](2026-12-13-ideal-harness-v2.md)
- [2026-12-07-review-proven-bugs](2026-12-07-review-proven-bugs.md)
- [2026-12-06-owner-identity-and-return-memory](2026-12-06-owner-identity-and-return-memory.md)
- [2026-12-04-context-folding](2026-12-04-context-folding.md)
- [2026-11-30-rules-skills-and-mcp-at-scale](2026-11-30-rules-skills-and-mcp-at-scale.md)
- [2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)
- [2026-11-09-gbrain-access-leaks](2026-11-09-gbrain-access-leaks.md)
- [2026-11-07-frontier-harness](2026-11-07-frontier-harness.md)
- [2026-11-06-qm-s1-edition](2026-11-06-qm-s1-edition.md)

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-12-14 | [2026-12-simplify-278121](../benchmarks/2026-12-simplify-278121/report.md) | reported | [Note](2026-12-14-simplify-278121.md) |
| 2026-12-14 | [2026-12-opus-stop-gate-52](../benchmarks/2026-12-opus-stop-gate-52/report.md) | reported | [Note](2026-12-14-opus-stop-gate-52.md) |
| 2026-12-14 | [2026-12-execution-memory](../benchmarks/2026-12-execution-memory/report.md) | reported | [Note](2026-12-14-execution-memory.md) |
| 2026-12-13 | [2026-12-ideal-harness-v2](../benchmarks/2026-12-ideal-harness-v2/report.md) | reported | [Note](2026-12-13-ideal-harness-v2.md) |
| 2026-12-11 | [2026-12-always-on-engineer-w3](../benchmarks/2026-12-always-on-engineer-w3/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-08 | [2026-12-always-on-engineer-w2](../benchmarks/2026-12-always-on-engineer-w2/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-07 | [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) | reported | [Note](2026-12-07-review-proven-bugs.md) |
| 2026-12-07 | [2026-12-05-always-on-week-qm](../benchmarks/2026-12-05-always-on-week-qm/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-07 | [2026-11-30-context-folding](../benchmarks/2026-11-30-context-folding/report.md) | reported | [Note](2026-12-04-context-folding.md) |
| 2026-12-06 | [2026-12-06-owner-identity-b2](../benchmarks/2026-12-06-owner-identity-b2/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-04 | [2026-12-always-on-engineer](../benchmarks/2026-12-always-on-engineer/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-03 | [2026-12-return-to-project](../benchmarks/2026-12-return-to-project/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-02 | [2026-11-21-owner-identity](../benchmarks/2026-11-21-owner-identity/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-02 | [2026-11-10-harness-zero-h2h-recall-rerun](../benchmarks/2026-11-10-harness-zero-h2h-recall-rerun/report.md) | reported | Inventory only |
| 2026-12-02 | [2026-11-10-gstack-skill-ablation](../benchmarks/2026-11-10-gstack-skill-ablation/results/README.md) | reported | Inventory only |
| 2026-11-30 | [2026-11-mcp-at-scale](../benchmarks/2026-11-mcp-at-scale/report.md) | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-30 | [2026-11-06-qm-s1-edition](../benchmarks/2026-11-06-qm-s1-edition/correction/README.md) | reported | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-29 | [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-29 | [2026-11-26-gstack-cheap-model](../benchmarks/2026-11-26-gstack-cheap-model/report.md) | reported | Inventory only |
| 2026-11-28 | [2026-12-c2-standing-rules](../benchmarks/2026-12-c2-standing-rules/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-28 | [2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-28 | [2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md) | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-27 | [2026-11-24-gbrain-first-wow](../benchmarks/2026-11-24-gbrain-first-wow/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-26 | [2026-11-09-gbrain-access-leaks](../benchmarks/2026-11-09-gbrain-access-leaks/report.md) | reported | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-25 | [2026-11-review-real-bugs](../benchmarks/2026-11-review-real-bugs/report.md) | reported | [Note](2026-12-07-review-proven-bugs.md) |
| 2026-11-25 | [2026-11-09-particle-swap](../benchmarks/2026-11-09-particle-swap/report.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-08-skill-resolver](../benchmarks/2026-11-08-skill-resolver/report.md) | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-25 | [2026-11-07-frontier-harness](../benchmarks/2026-11-07-frontier-harness/report.md) | reported | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-24 | [2026-11-22-always-on-week](../benchmarks/2026-11-22-always-on-week/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-24 | [2026-11-20-h10-rule-placement-rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md) | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-23 | [2026-11-21-shared-brain-access](../benchmarks/2026-11-21-shared-brain-access/report.md) | reported | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-22 | [2026-11-17-gbrain-install](../benchmarks/2026-11-17-gbrain-install/results/README.md) | reported | Inventory only |
| 2026-11-19 | [2026-11-09-regression-canary](../benchmarks/2026-11-09-regression-canary/report.md) | reported | Inventory only |
| 2026-11-18 | [2026-11-10-gstack-delivery](../benchmarks/2026-11-10-gstack-delivery/results/README.md) | reported | Inventory only |
| 2026-11-16 | [2026-11-14-fable-diagnosis](../benchmarks/2026-11-14-fable-diagnosis/report.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-15 | [2026-11-14-shared-bot-scope](../benchmarks/2026-11-14-shared-bot-scope/report.md) | reported | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-12 | [2026-11-12-fable-5-2-coding-cc322](../benchmarks/2026-11-12-fable-5-2-coding-cc322/report.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-11 | [2026-11-09-fable-5-2-coding](../benchmarks/2026-11-09-fable-5-2-coding/report.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-08 | [2026-11-07-h10-instruction-placement](../benchmarks/2026-11-07-h10-instruction-placement/report.md) | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-08 | [2026-11-06-prompt-archaeology-joint](../benchmarks/2026-11-06-prompt-archaeology-joint/report.md) | reported | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-07 | [2026-11-06-harness-zero-h2h](../benchmarks/2026-11-06-harness-zero-h2h/report.md) | reported | Inventory only |
| 2026-11-07 | [2026-11-02-v04-cal-r1](../benchmarks/2026-11-02-v04-cal-r1/report.md) | reported | Inventory only |
| 2026-11-07 | [2026-11-01-waterfall-frontier](../benchmarks/2026-11-01-waterfall-frontier/report.md) | reported | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-06 | [2026-11-03-qm-s1-gstack-probe](../benchmarks/2026-11-03-qm-s1-gstack-probe/report.md) | reported | Inventory only |
| 2026-11-06 | [2026-11-03-qm-c4-told-live](../benchmarks/2026-11-03-qm-c4-told-live/report.md) | reported | Inventory only |
| 2026-11-06 | [2026-11-02-v04-transfer](../benchmarks/2026-11-02-v04-transfer/PREREGISTRATION.md) | prereg-only (raw results, no report.md) | Inventory only |
| 2026-11-06 | [2026-11-02-v04-frozen-dev](../benchmarks/2026-11-02-v04-frozen-dev/PREREGISTRATION.md) | prereg-only (cancelled) | Inventory only |
| 2026-11-06 | [2026-11-02-v04-cal-r4](../benchmarks/2026-11-02-v04-cal-r4/PREREGISTRATION.md) | prereg-only (raw results, no report.md) | Inventory only |
| 2026-11-06 | [2026-11-02-v04-cal-r3](../benchmarks/2026-11-02-v04-cal-r3/PREREGISTRATION.md) | prereg-only (raw results, no report.md) | Inventory only |
| 2026-11-06 | [2026-11-02-v04-cal-r2](../benchmarks/2026-11-02-v04-cal-r2/PREREGISTRATION.md) | prereg-only (raw results, no report.md) | Inventory only |
| 2026-11-06 | [2026-11-01-prompt-archaeology](../benchmarks/2026-11-01-prompt-archaeology/report.md) | reported | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-06 | [2026-10-31-harness-zero-select](../benchmarks/2026-10-31-harness-zero-select/report.md) | reported | Inventory only |
| 2026-11-05 | [2026-11-04-matrix-mu](../benchmarks/2026-11-04-matrix-mu/report.md) | reported | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-04 | [2026-11-01-installer-cc-codex](../benchmarks/2026-11-01-installer-cc-codex/report.md) | reported | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-03 | [2026-11-02-qm-brain-native](../benchmarks/2026-11-02-qm-brain-native/PREREGISTRATION.md) | prereg-only (design) | Inventory only |
| 2026-11-03 | [2026-10-31-v03-opus-dev](../benchmarks/2026-10-31-v03-opus-dev/report.md) | reported | Inventory only |
| 2026-11-02 | [2026-11-01-tool-discipline-start](../benchmarks/2026-11-01-tool-discipline-start/report.md) | reported | Inventory only |
| 2026-10-31 | [2026-10-30-gstack-native-pilot](../benchmarks/2026-10-30-gstack-native-pilot/PREREGISTRATION.md) | prereg-only | Inventory only |

## `anthropic:claude-fable-5-2` (4 benchmark folders, 1 journal note)

*Anthropic Claude Fable 5.2*

**Canonical journal notes:**
- [2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-16 | [2026-11-14-fable-diagnosis](../benchmarks/2026-11-14-fable-diagnosis/report.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-12 | [2026-11-12-fable-5-2-coding-cc322](../benchmarks/2026-11-12-fable-5-2-coding-cc322/report.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-11 | [2026-11-09-fable-5-2-coding](../benchmarks/2026-11-09-fable-5-2-coding/report.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |

## `anthropic:claude-fable-5-1` (3 benchmark folders, 2 journal notes)

*Anthropic Claude Fable 5.1*

**Canonical journal notes:**
- [2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)
- [2026-11-07-frontier-harness](2026-11-07-frontier-harness.md)

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-11-25 | [2026-11-07-frontier-harness](../benchmarks/2026-11-07-frontier-harness/report.md) | reported | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-12 | [2026-11-12-fable-5-2-coding-cc322](../benchmarks/2026-11-12-fable-5-2-coding-cc322/report.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-11 | [2026-11-09-fable-5-2-coding](../benchmarks/2026-11-09-fable-5-2-coding/report.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |

## `anthropic:claude-sonnet-5-5` (10 benchmark folders, 1 journal note)

*Anthropic Claude Sonnet 5.5 (legacy / near-frontier shootout)*

**Canonical journal notes:**
- [2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-06 | [2026-11-01-replicate-validation](../benchmarks/2026-11-01-replicate-validation/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-28-gbrain-memory-fix-b](../benchmarks/2026-10-28-gbrain-memory-fix-b/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-26-gbrain-memory](../benchmarks/2026-10-26-gbrain-memory/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-25-v02-heldout](../benchmarks/2026-10-25-v02-heldout/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-24-m3-heldout](../benchmarks/2026-10-24-m3-heldout/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-24-gbrain-arm](../benchmarks/2026-10-24-gbrain-arm/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-23-m2-pilot](../benchmarks/2026-10-23-m2-pilot/report.md) | reported | Inventory only |
| 2026-10-28 | [2026-10-27-gbrain-memory-fix](../benchmarks/2026-10-27-gbrain-memory-fix/PREREGISTRATION.md) | prereg-only (superseded) | Inventory only |
| 2026-10-22 | [2026-10-22-m0-smoke](../benchmarks/2026-10-22-m0-smoke/PREREGISTRATION.md) | prereg-only | Inventory only |

## `anthropic:claude-haiku-5-5` (23 benchmark folders, 0 journal notes)

*Anthropic Claude Haiku 5.5 (legacy October pilots & replications)*

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-12-02 | [2026-10-30-laneb-tb2-replication](../benchmarks/2026-10-30-laneb-tb2-replication/PREREGISTRATION.md) | prereg-only | Inventory only |
| 2026-11-03 | [2026-10-31-anatomy-instruction-route](../benchmarks/2026-10-31-anatomy-instruction-route/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-30-v03-ar-reread](../benchmarks/2026-10-30-v03-ar-reread/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-30-host-harness-pilot](../benchmarks/2026-10-30-host-harness-pilot/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-29-v03-pilot](../benchmarks/2026-10-29-v03-pilot/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-29-v03-installer-dev](../benchmarks/2026-10-29-v03-installer-dev/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-28-gbrain-memory-fix-b](../benchmarks/2026-10-28-gbrain-memory-fix-b/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-26-gbrain-memory](../benchmarks/2026-10-26-gbrain-memory/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-25-v02-pilot](../benchmarks/2026-10-25-v02-pilot/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-25-v02-heldout](../benchmarks/2026-10-25-v02-heldout/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-25-qm-probes-qp07](../benchmarks/2026-10-25-qm-probes-qp07/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-25-qm-probes](../benchmarks/2026-10-25-qm-probes/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-25-qm-inner-harness](../benchmarks/2026-10-25-qm-inner-harness/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-verbs](../benchmarks/2026-10-25-gbrain-verbs/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-scoped](../benchmarks/2026-10-25-gbrain-scoped/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-ladder](../benchmarks/2026-10-25-gbrain-ladder/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-installer-hook](../benchmarks/2026-10-25-gbrain-installer-hook/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-installer](../benchmarks/2026-10-25-gbrain-installer/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-25-company-brain](../benchmarks/2026-10-25-company-brain/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-24-m3-sensitivity-haiku](../benchmarks/2026-10-24-m3-sensitivity-haiku/report.md) | reported | Inventory only |
| 2026-11-03 | [2026-10-24-gbrain-arm](../benchmarks/2026-10-24-gbrain-arm/report.md) | reported | Inventory only |
| 2026-10-31 | [2026-10-30-gstack-native-pilot](../benchmarks/2026-10-30-gstack-native-pilot/PREREGISTRATION.md) | prereg-only | Inventory only |
| 2026-10-28 | [2026-10-27-gbrain-memory-fix](../benchmarks/2026-10-27-gbrain-memory-fix/PREREGISTRATION.md) | prereg-only (superseded) | Inventory only |

## `openai:gpt-6.3-astra` (4 benchmark folders, 2 journal notes)

*OpenAI GPT-6.3 Astra*

**Canonical journal notes:**
- [2026-12-13-openclaw-2026-12-10-astra](2026-12-13-openclaw-2026-12-10-astra.md)
- [2026-12-12-gpt-6.3-astra-scoreboard](2026-12-12-gpt-6.3-astra-scoreboard.md)

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-12-23 | [2026-12-frontier-hard-bugs](../benchmarks/2026-12-frontier-hard-bugs/PREREGISTRATION.md) | prereg-only | Inventory only |
| 2026-12-22 | [2026-12-frontier-job-fit](../benchmarks/2026-12-frontier-job-fit/PREREGISTRATION.md) | prereg-only | Inventory only |
| 2026-12-13 | [2026-12-openclaw-2026-12-10-astra](../benchmarks/2026-12-openclaw-2026-12-10-astra/report.md) | reported | [Note](2026-12-13-openclaw-2026-12-10-astra.md) |
| 2026-12-12 | [2026-12-gpt-6.3-astra-scoreboard](../benchmarks/2026-12-gpt-6.3-astra-scoreboard/report.md) | reported | [Note](2026-12-12-gpt-6.3-astra-scoreboard.md) |

## `openai:gpt-6.2-sol` (16 benchmark folders, 6 journal notes)

*OpenAI GPT-6.2 Sol*

**Canonical journal notes:**
- [2026-12-07-review-proven-bugs](2026-12-07-review-proven-bugs.md)
- [2026-12-06-owner-identity-and-return-memory](2026-12-06-owner-identity-and-return-memory.md)
- [2026-12-04-context-folding](2026-12-04-context-folding.md)
- [2026-11-30-rules-skills-and-mcp-at-scale](2026-11-30-rules-skills-and-mcp-at-scale.md)
- [2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)
- [2026-11-09-gbrain-access-leaks](2026-11-09-gbrain-access-leaks.md)

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-12-07 | [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) | reported | [Note](2026-12-07-review-proven-bugs.md) |
| 2026-12-07 | [2026-11-30-context-folding](../benchmarks/2026-11-30-context-folding/report.md) | reported | [Note](2026-12-04-context-folding.md) |
| 2026-12-06 | [2026-12-06-owner-identity-b2](../benchmarks/2026-12-06-owner-identity-b2/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-04 | [2026-12-always-on-engineer](../benchmarks/2026-12-always-on-engineer/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-03 | [2026-12-return-to-project](../benchmarks/2026-12-return-to-project/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-02 | [2026-11-21-owner-identity](../benchmarks/2026-11-21-owner-identity/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-29 | [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-29 | [2026-11-26-gstack-cheap-model](../benchmarks/2026-11-26-gstack-cheap-model/report.md) | reported | Inventory only |
| 2026-11-28 | [2026-12-c2-standing-rules](../benchmarks/2026-12-c2-standing-rules/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-28 | [2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-28 | [2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md) | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-27 | [2026-11-24-gbrain-first-wow](../benchmarks/2026-11-24-gbrain-first-wow/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-26 | [2026-11-09-gbrain-access-leaks](../benchmarks/2026-11-09-gbrain-access-leaks/report.md) | reported | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-24 | [2026-11-20-h10-rule-placement-rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md) | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-23 | [2026-11-21-shared-brain-access](../benchmarks/2026-11-21-shared-brain-access/report.md) | reported | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-22 | [2026-11-17-gbrain-install](../benchmarks/2026-11-17-gbrain-install/results/README.md) | reported | Inventory only |

## `openai:gpt-6.1-sol` (22 benchmark folders, 6 journal notes)

*OpenAI GPT-6.1 Sol*

**Canonical journal notes:**
- [2026-12-07-review-proven-bugs](2026-12-07-review-proven-bugs.md)
- [2026-11-30-rules-skills-and-mcp-at-scale](2026-11-30-rules-skills-and-mcp-at-scale.md)
- [2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)
- [2026-11-09-gbrain-access-leaks](2026-11-09-gbrain-access-leaks.md)
- [2026-11-07-frontier-harness](2026-11-07-frontier-harness.md)
- [2026-11-06-qm-s1-edition](2026-11-06-qm-s1-edition.md)

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-12-02 | [2026-11-10-gstack-skill-ablation](../benchmarks/2026-11-10-gstack-skill-ablation/results/README.md) | reported | Inventory only |
| 2026-11-30 | [2026-11-06-qm-s1-edition](../benchmarks/2026-11-06-qm-s1-edition/correction/README.md) | reported | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-review-real-bugs](../benchmarks/2026-11-review-real-bugs/report.md) | reported | [Note](2026-12-07-review-proven-bugs.md) |
| 2026-11-25 | [2026-11-09-particle-swap](../benchmarks/2026-11-09-particle-swap/report.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-08-skill-resolver](../benchmarks/2026-11-08-skill-resolver/report.md) | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-25 | [2026-11-07-frontier-harness](../benchmarks/2026-11-07-frontier-harness/report.md) | reported | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-22 | [2026-11-17-gbrain-install](../benchmarks/2026-11-17-gbrain-install/results/README.md) | reported | Inventory only |
| 2026-11-19 | [2026-11-09-regression-canary](../benchmarks/2026-11-09-regression-canary/report.md) | reported | Inventory only |
| 2026-11-18 | [2026-11-10-gstack-delivery](../benchmarks/2026-11-10-gstack-delivery/results/README.md) | reported | Inventory only |
| 2026-11-15 | [2026-11-14-shared-bot-scope](../benchmarks/2026-11-14-shared-bot-scope/report.md) | reported | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-08 | [2026-11-07-h10-instruction-placement](../benchmarks/2026-11-07-h10-instruction-placement/report.md) | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-08 | [2026-11-06-prompt-archaeology-joint](../benchmarks/2026-11-06-prompt-archaeology-joint/report.md) | reported | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-07 | [2026-11-06-harness-zero-h2h](../benchmarks/2026-11-06-harness-zero-h2h/report.md) | reported | Inventory only |
| 2026-11-07 | [2026-11-01-waterfall-frontier](../benchmarks/2026-11-01-waterfall-frontier/report.md) | reported | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-06 | [2026-11-03-qm-s1-gstack-probe](../benchmarks/2026-11-03-qm-s1-gstack-probe/report.md) | reported | Inventory only |
| 2026-11-06 | [2026-11-03-qm-c4-told-live](../benchmarks/2026-11-03-qm-c4-told-live/report.md) | reported | Inventory only |
| 2026-11-06 | [2026-11-01-prompt-archaeology](../benchmarks/2026-11-01-prompt-archaeology/report.md) | reported | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-06 | [2026-10-31-harness-zero-select](../benchmarks/2026-10-31-harness-zero-select/report.md) | reported | Inventory only |
| 2026-11-05 | [2026-11-04-matrix-mu](../benchmarks/2026-11-04-matrix-mu/report.md) | reported | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-04 | [2026-11-01-installer-cc-codex](../benchmarks/2026-11-01-installer-cc-codex/report.md) | reported | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-03 | [2026-11-02-qm-brain-native](../benchmarks/2026-11-02-qm-brain-native/PREREGISTRATION.md) | prereg-only (design) | Inventory only |

## `openai:gpt-6-astra` (2 benchmark folders, 2 journal notes)

*OpenAI GPT-6 Astra*

**Canonical journal notes:**
- [2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)
- [2026-11-07-frontier-harness](2026-11-07-frontier-harness.md)

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-07-frontier-harness](../benchmarks/2026-11-07-frontier-harness/report.md) | reported | [Note](2026-11-07-frontier-harness.md) |

## `openai:gpt-6-luna` (1 benchmark folder, 0 journal notes)

*OpenAI GPT-6 Luna (October host-harness pilot)*

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-11-03 | [2026-10-30-host-harness-pilot](../benchmarks/2026-10-30-host-harness-pilot/report.md) | reported | Inventory only |

## `google:gemini-4-neon` (8 benchmark folders, 5 journal notes)

*Google Gemini 4 Neon*

**Canonical journal notes:**
- [2026-12-14-simplify-278121](2026-12-14-simplify-278121.md)
- [2026-12-14-execution-memory](2026-12-14-execution-memory.md)
- [2026-12-13-ideal-harness-v2](2026-12-13-ideal-harness-v2.md)
- [2026-12-08-gemini-neon-scoreboard](2026-12-08-gemini-neon-scoreboard.md)
- [2026-12-06-owner-identity-and-return-memory](2026-12-06-owner-identity-and-return-memory.md)

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-12-23 | [2026-12-frontier-hard-bugs](../benchmarks/2026-12-frontier-hard-bugs/PREREGISTRATION.md) | prereg-only | Inventory only |
| 2026-12-22 | [2026-12-frontier-job-fit](../benchmarks/2026-12-frontier-job-fit/PREREGISTRATION.md) | prereg-only | Inventory only |
| 2026-12-14 | [2026-12-simplify-278121](../benchmarks/2026-12-simplify-278121/report.md) | reported | [Note](2026-12-14-simplify-278121.md) |
| 2026-12-14 | [2026-12-execution-memory](../benchmarks/2026-12-execution-memory/report.md) | reported | [Note](2026-12-14-execution-memory.md) |
| 2026-12-13 | [2026-12-ideal-harness-v2](../benchmarks/2026-12-ideal-harness-v2/report.md) | reported | [Note](2026-12-13-ideal-harness-v2.md) |
| 2026-12-11 | [2026-12-always-on-engineer-w3](../benchmarks/2026-12-always-on-engineer-w3/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-08 | [2026-12-gemini-neon-scoreboard](../benchmarks/2026-12-gemini-neon-scoreboard/report.md) | reported | [Note](2026-12-08-gemini-neon-scoreboard.md) |
| 2026-12-08 | [2026-12-always-on-engineer-w2](../benchmarks/2026-12-always-on-engineer-w2/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |

## `google:gemini-4-carbon` (1 benchmark folder, 1 journal note)

*Google Gemini 4 Carbon*

**Canonical journal notes:**
- [2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |

## `google:gemini-4-hydrogen` (1 benchmark folder, 1 journal note)

*Google Gemini 4 Hydrogen*

**Canonical journal notes:**
- [2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |

## `particle:particle-1` (16 benchmark folders, 7 journal notes)

*Particle particle-1*

**Canonical journal notes:**
- [2026-12-14-simplify-278121](2026-12-14-simplify-278121.md)
- [2026-12-14-execution-memory](2026-12-14-execution-memory.md)
- [2026-12-07-review-proven-bugs](2026-12-07-review-proven-bugs.md)
- [2026-12-06-owner-identity-and-return-memory](2026-12-06-owner-identity-and-return-memory.md)
- [2026-11-30-rules-skills-and-mcp-at-scale](2026-11-30-rules-skills-and-mcp-at-scale.md)
- [2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)
- [2026-11-09-gbrain-access-leaks](2026-11-09-gbrain-access-leaks.md)

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-12-14 | [2026-12-simplify-278121](../benchmarks/2026-12-simplify-278121/report.md) | reported | [Note](2026-12-14-simplify-278121.md) |
| 2026-12-14 | [2026-12-execution-memory](../benchmarks/2026-12-execution-memory/report.md) | reported | [Note](2026-12-14-execution-memory.md) |
| 2026-12-07 | [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) | reported | [Note](2026-12-07-review-proven-bugs.md) |
| 2026-12-02 | [2026-11-21-owner-identity](../benchmarks/2026-11-21-owner-identity/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-30 | [2026-11-mcp-at-scale](../benchmarks/2026-11-mcp-at-scale/report.md) | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-29 | [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-29 | [2026-11-26-gstack-cheap-model](../benchmarks/2026-11-26-gstack-cheap-model/report.md) | reported | Inventory only |
| 2026-11-28 | [2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md) | reported | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-27 | [2026-11-24-gbrain-first-wow](../benchmarks/2026-11-24-gbrain-first-wow/report.md) | reported | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-26 | [2026-11-09-gbrain-access-leaks](../benchmarks/2026-11-09-gbrain-access-leaks/report.md) | reported | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-25 | [2026-11-review-real-bugs](../benchmarks/2026-11-review-real-bugs/report.md) | reported | [Note](2026-12-07-review-proven-bugs.md) |
| 2026-11-25 | [2026-11-09-particle-swap](../benchmarks/2026-11-09-particle-swap/report.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-22 | [2026-11-17-gbrain-install](../benchmarks/2026-11-17-gbrain-install/results/README.md) | reported | Inventory only |
| 2026-11-19 | [2026-11-09-regression-canary](../benchmarks/2026-11-09-regression-canary/report.md) | reported | Inventory only |
| 2026-11-18 | [2026-11-10-gstack-delivery](../benchmarks/2026-11-10-gstack-delivery/results/README.md) | reported | Inventory only |
| 2026-11-03 | [2026-11-02-qm-brain-native](../benchmarks/2026-11-02-qm-brain-native/PREREGISTRATION.md) | prereg-only (design) | Inventory only |

## `xai:grok-4.7` (1 benchmark folder, 1 journal note)

*xAI Grok 4.7*

**Canonical journal notes:**
- [2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |

## `openrouter:deepseek/deepseek-v4.1-flash-1017` (2 benchmark folders, 1 journal note)

*DeepSeek V4.1 Flash 1017 (OpenRouter)*

**Canonical journal notes:**
- [2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-09-particle-swap](../benchmarks/2026-11-09-particle-swap/report.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |

## `openrouter:meta/muse-wonder` (1 benchmark folder, 1 journal note)

*Meta Muse Wonder (OpenRouter)*

**Canonical journal notes:**
- [2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |

## `openrouter:moonshotai/kimi-k3.1-pro` (1 benchmark folder, 1 journal note)

*Moonshot Kimi K3.1 Pro (OpenRouter)*

**Canonical journal notes:**
- [2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |

## `openrouter:z-ai/glm-5.3` (1 benchmark folder, 1 journal note)

*Z.ai GLM 5.3 (OpenRouter, Baidu fp8 host)*

**Canonical journal notes:**
- [2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Status | Journal note |
|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | reported | [Note](2026-11-16-frontier-shootout-and-fable.md) |

## Legacy unpinned exact model string (2 benchmark folders, 1 journal note)

These two early November 2026 folders named their models only in prose rather than committing an exact API model ID string in structured JSON:

| Date | Study folder | Prose model mention | Journal note |
|---|---|---|---|
| 2026-12-02 | [2026-11-03-investigate-gate](../benchmarks/2026-11-03-investigate-gate/report.md) | Claude Opus 5.5, GPT-6.1 Sol (unpinned legacy) | [Note](2026-11-02-opus-gstack-steps-not-followed.md) |
| 2026-12-02 | [2026-11-01-opus-gstack-follow](../benchmarks/2026-11-01-opus-gstack-follow/report.md) | Claude Opus 5.5 (unpinned legacy) | [Note](2026-11-02-opus-gstack-steps-not-followed.md) |

## Meta-analysis (no new evaluated agent trials, 1 benchmark folder)

- [2026-11-09-failure-mining](../benchmarks/2026-11-09-failure-mining/report.md): coded 1,998 failed multi-user transcripts from prior Opus 5.5 and GPT-6.1 Sol frontier runs ([Note](2026-11-09-gbrain-access-leaks.md)).

## Observer, judge, labeller, extraction & housekeeping models (not evaluated subjects)

Models listed here acted as stop-gate observers, blind judges, failure labellers, standalone importer extractors, embeddings, or shipped harness housekeeping models rather than evaluated agent subjects:

### `anthropic:claude-opus-5-5`

- **Role:** Stop-gate observer (both Opus & Neon runs); blind judge; gold checker; Row P extractor
- 2026-12-14 · [2026-12-simplify-278121](../benchmarks/2026-12-simplify-278121/report.md) ([Note](2026-12-14-simplify-278121.md))
- 2026-12-13 · [2026-12-ideal-harness-v2](../benchmarks/2026-12-ideal-harness-v2/report.md) ([Note](2026-12-13-ideal-harness-v2.md))
- 2026-12-07 · [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) ([Note](2026-12-07-review-proven-bugs.md))
- 2026-12-06 · [2026-12-06-owner-identity-b2](../benchmarks/2026-12-06-owner-identity-b2/report.md) ([Note](2026-12-06-owner-identity-and-return-memory.md))
- 2026-11-29 · [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) ([Note](2026-11-30-rules-skills-and-mcp-at-scale.md))
- 2026-11-25 · [2026-11-09-failure-mining](../benchmarks/2026-11-09-failure-mining/report.md) ([Note](2026-11-09-gbrain-access-leaks.md))

### `google:gemini-4-neon`

- **Role:** Cross-family stop-gate observer; blind review/adjudication judge
- 2026-12-14 · [2026-12-opus-stop-gate-52](../benchmarks/2026-12-opus-stop-gate-52/report.md) ([Note](2026-12-14-opus-stop-gate-52.md))
- 2026-12-07 · [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) ([Note](2026-12-07-review-proven-bugs.md))
- 2026-11-25 · [2026-11-review-real-bugs](../benchmarks/2026-11-review-real-bugs/report.md) ([Note](2026-12-07-review-proven-bugs.md))

### `openai:gpt-6.2-astra`

- **Role:** Blind panel judge & gstack /review second-model reader
- 2026-12-07 · [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) ([Note](2026-12-07-review-proven-bugs.md))
- 2026-11-29 · [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) ([Note](2026-11-30-rules-skills-and-mcp-at-scale.md))

### `openai:gpt-6-astra`

- **Role:** Gold failure-mining checker; Stage 1 code-reading review judge
- 2026-11-25 · [2026-11-review-real-bugs](../benchmarks/2026-11-review-real-bugs/report.md) ([Note](2026-12-07-review-proven-bugs.md))
- 2026-11-25 · [2026-11-09-failure-mining](../benchmarks/2026-11-09-failure-mining/report.md) ([Note](2026-11-09-gbrain-access-leaks.md))

### `particle:particle-1`

- **Role:** Failure-mining transcript labeller; blind panel judge
- 2026-11-29 · [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) ([Note](2026-11-30-rules-skills-and-mcp-at-scale.md))
- 2026-11-25 · [2026-11-09-failure-mining](../benchmarks/2026-11-09-failure-mining/report.md) ([Note](2026-11-09-gbrain-access-leaks.md))

### `openai:gpt-5.6-luna`

- **Role:** QM shipped housekeeping (session titles & utility calls)
- 2026-12-13 · [2026-12-openclaw-2026-12-10-astra](../benchmarks/2026-12-openclaw-2026-12-10-astra/report.md) ([Note](2026-12-13-openclaw-2026-12-10-astra.md))
- 2026-12-12 · [2026-12-gpt-6.3-astra-scoreboard](../benchmarks/2026-12-gpt-6.3-astra-scoreboard/report.md) ([Note](2026-12-12-gpt-6.3-astra-scoreboard.md))
- 2026-11-28 · [2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md) ([Note](2026-11-16-frontier-shootout-and-fable.md))

### `anthropic:claude-haiku-5-5`

- **Role:** Shipped harness housekeeping (Claude Code / OpenClaw / QM); gbrain Row P extraction
- 2026-12-07 · [2026-11-30-context-folding](../benchmarks/2026-11-30-context-folding/report.md) ([Note](2026-12-04-context-folding.md))
- 2026-12-06 · [2026-12-06-owner-identity-b2](../benchmarks/2026-12-06-owner-identity-b2/report.md) ([Note](2026-12-06-owner-identity-and-return-memory.md))
- 2026-11-29 · [2026-11-26-gstack-cheap-model](../benchmarks/2026-11-26-gstack-cheap-model/report.md) (Inventory only)
- 2026-11-28 · [2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md) ([Note](2026-11-16-frontier-shootout-and-fable.md))
- 2026-11-27 · [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) ([Note](2026-11-16-frontier-shootout-and-fable.md))
- 2026-11-25 · [2026-11-09-particle-swap](../benchmarks/2026-11-09-particle-swap/report.md) ([Note](2026-11-16-frontier-shootout-and-fable.md))
- 2026-11-25 · [2026-11-07-frontier-harness](../benchmarks/2026-11-07-frontier-harness/report.md) ([Note](2026-11-07-frontier-harness.md))
- 2026-11-24 · [2026-11-22-always-on-week](../benchmarks/2026-11-22-always-on-week/report.md) ([Note](2026-12-06-owner-identity-and-return-memory.md))

### `anthropic:claude-sonnet-5-5`

- **Role:** QM shipped housekeeping (session titles)
- 2026-11-28 · [2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md) ([Note](2026-11-16-frontier-shootout-and-fable.md))
- 2026-11-24 · [2026-11-22-always-on-week](../benchmarks/2026-11-22-always-on-week/report.md) ([Note](2026-12-06-owner-identity-and-return-memory.md))

### `google:gemini-3-flash-preview`

- **Role:** Gemini CLI shipped housekeeping
- 2026-12-08 · [2026-12-gemini-neon-scoreboard](../benchmarks/2026-12-gemini-neon-scoreboard/report.md) ([Note](2026-12-08-gemini-neon-scoreboard.md))
- 2026-11-27 · [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) ([Note](2026-11-16-frontier-shootout-and-fable.md))

### `google:gemini-3.1-pro-preview-customtools`

- **Role:** Gemini CLI shipped housekeeping
- 2026-12-08 · [2026-12-gemini-neon-scoreboard](../benchmarks/2026-12-gemini-neon-scoreboard/report.md) ([Note](2026-12-08-gemini-neon-scoreboard.md))
- 2026-11-27 · [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) ([Note](2026-11-16-frontier-shootout-and-fable.md))

### `xai:grok-4`

- **Role:** Grok Build shipped housekeeping
- 2026-11-27 · [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) ([Note](2026-11-16-frontier-shootout-and-fable.md))

### `openai:text-embedding-3-small`

- **Role:** gbrain semantic embeddings
- 2026-11-03 · [2026-10-25-gbrain-ladder](../benchmarks/2026-10-25-gbrain-ladder/report.md) (Inventory only)
