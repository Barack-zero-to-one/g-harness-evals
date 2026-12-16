# Research Journal: Browse by Exact Model & Version

[Journal Hub](README.md) · [By Date](by-date.md) · [By Exact Model](by-model.md) · [By Harness & Version](by-harness.md) · [By Research Question](by-question.md) · [Note Template](TEMPLATE.md)

> **Sister Research Journal:** This journal covers **agent harnesses, models, memory, context, and add-ons with the model held fixed** in `garrytan/g-harness-evals`. For **workflow skills, code-review prompts, and skill ablations**, see the companion Research Journal in [garrytan/gstack-evals](https://github.com/garrytan/gstack-evals/blob/main/docs/research-journal/README.md) ([README entry](https://github.com/garrytan/gstack-evals#research-journal) · [findings index](https://github.com/garrytan/gstack-evals/blob/main/docs/findings-index.md)). Cross-repo evaluation themes are linked here only after public results are frozen and published.

Every evaluated subject model is grouped below by its exact API model identifier so results from different model generations (such as `gpt-6.1-sol` vs `gpt-6.2-sol` vs `gpt-6.3-astra`, or `gemini-4-carbon` vs `gemini-4-neon`) are never conflated. **Observer, judge, calibration, and harness-housekeeping roles are separated explicitly** at the bottom, and legacy studies that did not pin exact API model strings are listed under **Unpinned model string (legacy)**.

## Anthropic Frontier & Coding Models

### `claude-opus-5-5` (62 benchmark folders, 12 journal notes)

**Journal notes:** [2026-12-14: 2026-12-14-opus-stop-gate-52](2026-12-14-opus-stop-gate-52.md) · [2026-12-14: 2026-12-14-simplify-278121](2026-12-14-simplify-278121.md) · [2026-12-14: 2026-12-14-execution-memory](2026-12-14-execution-memory.md) · [2026-12-13: 2026-12-13-ideal-harness-v2](2026-12-13-ideal-harness-v2.md) · [2026-12-07: 2026-12-07-review-proven-bugs](2026-12-07-review-proven-bugs.md) · [2026-12-06: 2026-12-06-owner-identity-and-return-memory](2026-12-06-owner-identity-and-return-memory.md) · [2026-12-04: 2026-12-04-context-folding](2026-12-04-context-folding.md) · [2026-11-30: 2026-11-30-rules-skills-and-mcp-at-scale](2026-11-30-rules-skills-and-mcp-at-scale.md) · [2026-11-16: 2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md) · [2026-11-09: 2026-11-09-gbrain-access-leaks](2026-11-09-gbrain-access-leaks.md) · [2026-11-07: 2026-11-07-frontier-harness](2026-11-07-frontier-harness.md) · [2026-11-06: 2026-11-06-qm-s1-edition](2026-11-06-qm-s1-edition.md)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-12-14 | [2026-12-simplify-278121](../benchmarks/2026-12-simplify-278121/report.md) | simplify-278121 reconciler (a9fcf607f7cd) | Orchestration & simplification | [Note](2026-12-14-simplify-278121.md) |
| 2026-12-14 | [2026-12-opus-stop-gate-52](../benchmarks/2026-12-opus-stop-gate-52/report.md) | Pi 1.5.0 | Stop-gates & layered harnesses | [Note](2026-12-14-opus-stop-gate-52.md) |
| 2026-12-14 | [2026-12-execution-memory](../benchmarks/2026-12-execution-memory/report.md) | execution-memory harness (e22d513d0109), gbrain #11746@7da23de9c1c3 | Memory, notes & owner attribution | [Note](2026-12-14-execution-memory.md) |
| 2026-12-13 | [2026-12-ideal-harness-v2](../benchmarks/2026-12-ideal-harness-v2/report.md) | Pi 1.5.0 | Stop-gates & layered harnesses | [Note](2026-12-13-ideal-harness-v2.md) |
| 2026-12-11 | [2026-12-always-on-engineer-w3](../benchmarks/2026-12-always-on-engineer-w3/report.md) | Claude Code 2.1.322, Gemini CLI 0.68.0, gbrain v0.60.832.0, gstack v1.109.3.0 | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-08 | [2026-12-always-on-engineer-w2](../benchmarks/2026-12-always-on-engineer-w2/report.md) | Claude Code 2.1.322, Gemini CLI 0.68.0, gbrain v0.60.809.0, gstack v1.109.0.0 | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-07 | [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) | Claude Code (unpinned legacy), Codex (unpinned legacy), gstack /review | Code review & workflow compliance | [Note](2026-12-07-review-proven-bugs.md) |
| 2026-12-07 | [2026-12-05-always-on-week-qm](../benchmarks/2026-12-05-always-on-week-qm/report.md) | QM main@77024e79, QM main@bb78521e, gbrain v0.60.763.0 | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-07 | [2026-11-30-context-folding](../benchmarks/2026-11-30-context-folding/report.md) | OpenClaw 2026.11.12 | Context management & prompt cuts | [Note](2026-12-04-context-folding.md) |
| 2026-12-06 | [2026-12-06-owner-identity-b2](../benchmarks/2026-12-06-owner-identity-b2/report.md) | gbrain v0.60.809.0 (host harnesses unpinned legacy) | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-04 | [2026-12-always-on-engineer](../benchmarks/2026-12-always-on-engineer/report.md) | Claude Code 2.1.322, Codex 0.172.0, gbrain v0.60.789.0, gbrain v0.60.798.0 (+more) | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-03 | [2026-12-return-to-project](../benchmarks/2026-12-return-to-project/report.md) | Claude Code 2.1.312, Codex 0.165.0, QM main@d700336b, gbrain v0.60.787.0 (+more) | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-02 | [2026-11-21-owner-identity](../benchmarks/2026-11-21-owner-identity/report.md) | gbrain v0.60.782.0 (host harnesses unpinned legacy) | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-02 | [2026-11-10-harness-zero-h2h-recall-rerun](../benchmarks/2026-11-10-harness-zero-h2h-recall-rerun/report.md) | Harness Zero (6aab4a298dbe) | Context management & prompt cuts | Inventory only |
| 2026-12-02 | [2026-11-10-gstack-skill-ablation](../benchmarks/2026-11-10-gstack-skill-ablation/results/README.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24 | Code review & workflow compliance | Inventory only |
| 2026-11-30 | [2026-11-mcp-at-scale](../benchmarks/2026-11-mcp-at-scale/report.md) | Claude Code 2.1.328, Codex 0.170.0, Hermes Agent v2026.9.24, OpenClaw 2026.11.5 (+more) | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-30 | [2026-11-06-qm-s1-edition](../benchmarks/2026-11-06-qm-s1-edition/correction/README.md) | QM main@90e4ced7, gstack 6cf00aee | Code review & workflow compliance | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-29 | [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, Pi 1.5.0 (+more) | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-29 | [2026-11-26-gstack-cheap-model](../benchmarks/2026-11-26-gstack-cheap-model/report.md) | Hermes Agent v0.23.1, Hermes Agent v2026.9.24, OpenClaw 2026.10.6, gstack 1.104.0.0 | Code review & workflow compliance | Inventory only |
| 2026-11-28 | [2026-12-c2-standing-rules](../benchmarks/2026-12-c2-standing-rules/report.md) | gbrain v0.60.781.0 (host harnesses unpinned legacy) | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-28 | [2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md) | QM main@77024e79 | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-28 | [2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md) | Claude Code 2.1.328, Codex 0.170.0, Codex 0.171.0, Hermes Agent v2026.9.24 (+more) | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-27 | [2026-11-24-gbrain-first-wow](../benchmarks/2026-11-24-gbrain-first-wow/report.md) | Claude Code 2.1.312, Codex 0.165.0 | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | Pi 1.5.0, Hermes Agent v2026.9.24, Hermes Agent v0.23.1, OpenClaw 2026.10.6 (+more) | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-26 | [2026-11-09-gbrain-access-leaks](../benchmarks/2026-11-09-gbrain-access-leaks/report.md) | gbrain v0.60.764.0 (host harnesses unpinned legacy) | Shared memory security & access control | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-25 | [2026-11-review-real-bugs](../benchmarks/2026-11-review-real-bugs/report.md) | Claude Code (unpinned legacy), OpenClaw (unpinned legacy), gstack /review | Code review & workflow compliance | [Note](2026-12-07-review-proven-bugs.md) |
| 2026-11-25 | [2026-11-09-particle-swap](../benchmarks/2026-11-09-particle-swap/report.md) | Pi 1.5.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6, DeepSeek Harness | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-09-failure-mining](../benchmarks/2026-11-09-failure-mining/report.md) | Meta-analysis (no new harness run) | Shared memory security & access control | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-25 | [2026-11-08-skill-resolver](../benchmarks/2026-11-08-skill-resolver/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-25 | [2026-11-07-frontier-harness](../benchmarks/2026-11-07-frontier-harness/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Plain harness scoreboards & cost | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-24 | [2026-11-22-always-on-week](../benchmarks/2026-11-22-always-on-week/report.md) | gbrain v0.60.763.0 | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-24 | [2026-11-20-h10-rule-placement-rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-23 | [2026-11-21-shared-brain-access](../benchmarks/2026-11-21-shared-brain-access/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Shared memory security & access control | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-22 | [2026-11-17-gbrain-install](../benchmarks/2026-11-17-gbrain-install/results/README.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Memory, notes & owner attribution | Inventory only |
| 2026-11-19 | [2026-11-09-regression-canary](../benchmarks/2026-11-09-regression-canary/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, gbrain 0.60.593.0 (+more) | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-18 | [2026-11-10-gstack-delivery](../benchmarks/2026-11-10-gstack-delivery/results/README.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Code review & workflow compliance | Inventory only |
| 2026-11-16 | [2026-11-14-fable-diagnosis](../benchmarks/2026-11-14-fable-diagnosis/report.md) | Claude Code 2.1.322 | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-15 | [2026-11-14-shared-bot-scope](../benchmarks/2026-11-14-shared-bot-scope/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Shared memory security & access control | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-12 | [2026-11-12-fable-5-2-coding-cc322](../benchmarks/2026-11-12-fable-5-2-coding-cc322/report.md) | Claude Code 2.1.312, Claude Code 2.1.322 | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-11 | [2026-11-09-fable-5-2-coding](../benchmarks/2026-11-09-fable-5-2-coding/report.md) | Claude Code 2.1.312 | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-08 | [2026-11-07-h10-instruction-placement](../benchmarks/2026-11-07-h10-instruction-placement/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-08 | [2026-11-06-prompt-archaeology-joint](../benchmarks/2026-11-06-prompt-archaeology-joint/report.md) | Claude Code 2.1.312, Codex 0.165.0, OpenClaw 2026.10.6 | Context management & prompt cuts | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-07 | [2026-11-06-harness-zero-h2h](../benchmarks/2026-11-06-harness-zero-h2h/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Context management & prompt cuts | Inventory only |
| 2026-11-07 | [2026-11-02-v04-cal-r1](../benchmarks/2026-11-02-v04-cal-r1/report.md) | gbrain 0.60.547.0 (host harnesses unpinned legacy) | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-07 | [2026-11-01-waterfall-frontier](../benchmarks/2026-11-01-waterfall-frontier/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Plain harness scoreboards & cost | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-06 | [2026-11-03-qm-s1-gstack-probe](../benchmarks/2026-11-03-qm-s1-gstack-probe/report.md) | Claude Code 2.1.210 | Code review & workflow compliance | Inventory only |
| 2026-11-06 | [2026-11-03-qm-c4-told-live](../benchmarks/2026-11-03-qm-c4-told-live/report.md) | QM v0.1.15, gbrain 0.60.546.0, gbrain 0.60.555.0, gbrain v0.60.555.0 | Memory, notes & owner attribution | Inventory only |
| 2026-11-06 | [2026-11-02-v04-transfer](../benchmarks/2026-11-02-v04-transfer/PREREGISTRATION.md) | gbrain 0.60.547.0 (host harnesses unpinned legacy) | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-06 | [2026-11-02-v04-frozen-dev](../benchmarks/2026-11-02-v04-frozen-dev/PREREGISTRATION.md) | gbrain 0.60.547.0 (host harnesses unpinned legacy) | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-06 | [2026-11-02-v04-cal-r4](../benchmarks/2026-11-02-v04-cal-r4/PREREGISTRATION.md) | gbrain 0.60.547.0 (host harnesses unpinned legacy) | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-06 | [2026-11-02-v04-cal-r3](../benchmarks/2026-11-02-v04-cal-r3/PREREGISTRATION.md) | gbrain 0.60.547.0 (host harnesses unpinned legacy) | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-06 | [2026-11-02-v04-cal-r2](../benchmarks/2026-11-02-v04-cal-r2/PREREGISTRATION.md) | gbrain 0.60.547.0 (host harnesses unpinned legacy) | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-06 | [2026-11-01-prompt-archaeology](../benchmarks/2026-11-01-prompt-archaeology/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 | Context management & prompt cuts | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-06 | [2026-10-31-harness-zero-select](../benchmarks/2026-10-31-harness-zero-select/report.md) | Harness Zero (e3eee2c6ac13) | Context management & prompt cuts | Inventory only |
| 2026-11-05 | [2026-11-04-matrix-mu](../benchmarks/2026-11-04-matrix-mu/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Plain harness scoreboards & cost | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-04 | [2026-11-01-installer-cc-codex](../benchmarks/2026-11-01-installer-cc-codex/report.md) | Claude Code 2.1.312, Codex 0.165.0, gbrain 0.60.554.0 | Shared memory security & access control | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-03 | [2026-11-02-qm-brain-native](../benchmarks/2026-11-02-qm-brain-native/PREREGISTRATION.md) | unpinned (legacy) | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-31-v03-opus-dev](../benchmarks/2026-10-31-v03-opus-dev/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6 | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-03 | [2026-10-30-v03-ar-reread](../benchmarks/2026-10-30-v03-ar-reread/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6, gbrain 0.60.522.0 | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-03 | [2026-10-29-v03-pilot](../benchmarks/2026-10-29-v03-pilot/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6, QM v0.1.15 | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-03 | [2026-10-29-v03-installer-dev](../benchmarks/2026-10-29-v03-installer-dev/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6, gbrain 0.60.498.0 | Memory, notes & owner attribution | Inventory only |
| 2026-11-02 | [2026-11-01-tool-discipline-start](../benchmarks/2026-11-01-tool-discipline-start/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6 | Code review & workflow compliance | Inventory only |

### `claude-fable-5-2` (4 benchmark folders, 1 journal notes)

**Journal notes:** [2026-11-16: 2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | Pi 1.5.0, Hermes Agent v2026.9.24, Hermes Agent v0.23.1, OpenClaw 2026.10.6 (+more) | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-16 | [2026-11-14-fable-diagnosis](../benchmarks/2026-11-14-fable-diagnosis/report.md) | Claude Code 2.1.322 | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-12 | [2026-11-12-fable-5-2-coding-cc322](../benchmarks/2026-11-12-fable-5-2-coding-cc322/report.md) | Claude Code 2.1.312, Claude Code 2.1.322 | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-11 | [2026-11-09-fable-5-2-coding](../benchmarks/2026-11-09-fable-5-2-coding/report.md) | Claude Code 2.1.312 | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |

### `claude-fable-5-1` (2 benchmark folders, 1 journal notes)

**Journal notes:** [2026-11-16: 2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-11-12 | [2026-11-12-fable-5-2-coding-cc322](../benchmarks/2026-11-12-fable-5-2-coding-cc322/report.md) | Claude Code 2.1.312, Claude Code 2.1.322 | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-11 | [2026-11-09-fable-5-2-coding](../benchmarks/2026-11-09-fable-5-2-coding/report.md) | Claude Code 2.1.312 | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |

## Anthropic Legacy / Early-Program Models (Not Frontier Evidence)

### `claude-sonnet-5-5` (17 benchmark folders, 1 journal notes)

**Journal notes:** [2026-11-16: 2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | Pi 1.5.0, Hermes Agent v2026.9.24, Hermes Agent v0.23.1, OpenClaw 2026.10.6 (+more) | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-06 | [2026-11-01-replicate-validation](../benchmarks/2026-11-01-replicate-validation/report.md) | OpenClaw 2026.10.6 | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-03 | [2026-10-28-gbrain-memory-fix-b](../benchmarks/2026-10-28-gbrain-memory-fix-b/report.md) | unpinned (legacy) | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-26-gbrain-memory](../benchmarks/2026-10-26-gbrain-memory/report.md) | unpinned (legacy) | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-25-v02-heldout](../benchmarks/2026-10-25-v02-heldout/report.md) | unpinned (legacy) | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-verbs](../benchmarks/2026-10-25-gbrain-verbs/report.md) | gbrain 0.60.431.0 (host harnesses unpinned legacy) | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-scoped](../benchmarks/2026-10-25-gbrain-scoped/report.md) | gbrain 0.60.452.0 | Shared memory security & access control | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-ladder](../benchmarks/2026-10-25-gbrain-ladder/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6, gbrain 0.60.431.0 | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-installer-hook](../benchmarks/2026-10-25-gbrain-installer-hook/report.md) | gbrain 10949a15 (host harnesses unpinned legacy) | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-installer](../benchmarks/2026-10-25-gbrain-installer/report.md) | gbrain 0.60.444.0 (host harnesses unpinned legacy) | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-25-company-brain](../benchmarks/2026-10-25-company-brain/report.md) | unpinned (legacy) | Shared memory security & access control | Inventory only |
| 2026-11-03 | [2026-10-24-m3-sensitivity-haiku](../benchmarks/2026-10-24-m3-sensitivity-haiku/report.md) | unpinned (legacy) | Plain harness scoreboards & cost | Inventory only |
| 2026-11-03 | [2026-10-24-m3-heldout](../benchmarks/2026-10-24-m3-heldout/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6, QM v0.1.15 | Plain harness scoreboards & cost | Inventory only |
| 2026-11-03 | [2026-10-24-gbrain-arm](../benchmarks/2026-10-24-gbrain-arm/report.md) | unpinned (legacy) | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-23-m2-pilot](../benchmarks/2026-10-23-m2-pilot/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6, QM v0.1.15 | Plain harness scoreboards & cost | Inventory only |
| 2026-10-28 | [2026-10-27-gbrain-memory-fix](../benchmarks/2026-10-27-gbrain-memory-fix/PREREGISTRATION.md) | unpinned (legacy) | Memory, notes & owner attribution | Inventory only |
| 2026-10-22 | [2026-10-22-m0-smoke](../benchmarks/2026-10-22-m0-smoke/PREREGISTRATION.md) | unpinned (legacy) | Benchmark calibration, canaries & tooling | Inventory only |

### `claude-haiku-5-5` (25 benchmark folders, 0 journal notes)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-11-03 | [2026-11-02-qm-brain-native](../benchmarks/2026-11-02-qm-brain-native/PREREGISTRATION.md) | unpinned (legacy) | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-31-v03-opus-dev](../benchmarks/2026-10-31-v03-opus-dev/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6 | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-03 | [2026-10-31-anatomy-instruction-route](../benchmarks/2026-10-31-anatomy-instruction-route/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6 | Rules, skills & MCPs at scale | Inventory only |
| 2026-11-03 | [2026-10-30-v03-ar-reread](../benchmarks/2026-10-30-v03-ar-reread/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6, gbrain 0.60.522.0 | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-03 | [2026-10-30-host-harness-pilot](../benchmarks/2026-10-30-host-harness-pilot/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 | Plain harness scoreboards & cost | Inventory only |
| 2026-11-03 | [2026-10-29-v03-pilot](../benchmarks/2026-10-29-v03-pilot/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6, QM v0.1.15 | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-03 | [2026-10-29-v03-installer-dev](../benchmarks/2026-10-29-v03-installer-dev/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6, gbrain 0.60.498.0 | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-28-gbrain-memory-fix-b](../benchmarks/2026-10-28-gbrain-memory-fix-b/report.md) | unpinned (legacy) | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-26-gbrain-memory](../benchmarks/2026-10-26-gbrain-memory/report.md) | unpinned (legacy) | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-25-v02-pilot](../benchmarks/2026-10-25-v02-pilot/report.md) | unpinned (legacy) | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-03 | [2026-10-25-v02-heldout](../benchmarks/2026-10-25-v02-heldout/report.md) | unpinned (legacy) | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-03 | [2026-10-25-qm-probes-qp07](../benchmarks/2026-10-25-qm-probes-qp07/report.md) | QM v0.1.15 | Plain harness scoreboards & cost | Inventory only |
| 2026-11-03 | [2026-10-25-qm-probes](../benchmarks/2026-10-25-qm-probes/report.md) | QM v0.1.15 | Plain harness scoreboards & cost | Inventory only |
| 2026-11-03 | [2026-10-25-qm-inner-harness](../benchmarks/2026-10-25-qm-inner-harness/report.md) | QM v0.1.15 | Plain harness scoreboards & cost | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-verbs](../benchmarks/2026-10-25-gbrain-verbs/report.md) | gbrain 0.60.431.0 (host harnesses unpinned legacy) | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-scoped](../benchmarks/2026-10-25-gbrain-scoped/report.md) | gbrain 0.60.452.0 | Shared memory security & access control | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-ladder](../benchmarks/2026-10-25-gbrain-ladder/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6, gbrain 0.60.431.0 | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-installer-hook](../benchmarks/2026-10-25-gbrain-installer-hook/report.md) | gbrain 10949a15 (host harnesses unpinned legacy) | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-25-gbrain-installer](../benchmarks/2026-10-25-gbrain-installer/report.md) | gbrain 0.60.444.0 (host harnesses unpinned legacy) | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-25-company-brain](../benchmarks/2026-10-25-company-brain/report.md) | unpinned (legacy) | Shared memory security & access control | Inventory only |
| 2026-11-03 | [2026-10-24-m3-sensitivity-haiku](../benchmarks/2026-10-24-m3-sensitivity-haiku/report.md) | unpinned (legacy) | Plain harness scoreboards & cost | Inventory only |
| 2026-11-03 | [2026-10-24-m3-heldout](../benchmarks/2026-10-24-m3-heldout/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6, QM v0.1.15 | Plain harness scoreboards & cost | Inventory only |
| 2026-11-03 | [2026-10-24-gbrain-arm](../benchmarks/2026-10-24-gbrain-arm/report.md) | unpinned (legacy) | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-23-m2-pilot](../benchmarks/2026-10-23-m2-pilot/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6, QM v0.1.15 | Plain harness scoreboards & cost | Inventory only |
| 2026-10-28 | [2026-10-27-gbrain-memory-fix](../benchmarks/2026-10-27-gbrain-memory-fix/PREREGISTRATION.md) | unpinned (legacy) | Memory, notes & owner attribution | Inventory only |

## OpenAI Models

### `gpt-6.3-astra` (2 benchmark folders, 2 journal notes)

**Journal notes:** [2026-12-13: 2026-12-13-openclaw-2026-12-10-astra](2026-12-13-openclaw-2026-12-10-astra.md) · [2026-12-12: 2026-12-12-gpt-6.3-astra-scoreboard](2026-12-12-gpt-6.3-astra-scoreboard.md)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-12-13 | [2026-12-openclaw-2026-12-10-astra](../benchmarks/2026-12-openclaw-2026-12-10-astra/report.md) | Codex 0.165.0, OpenClaw 2026.10.6, OpenClaw 2026.12.10, QM main@cca4ad07 | Plain harness scoreboards & cost | [Note](2026-12-13-openclaw-2026-12-10-astra.md) |
| 2026-12-12 | [2026-12-gpt-6.3-astra-scoreboard](../benchmarks/2026-12-gpt-6.3-astra-scoreboard/report.md) | Codex 0.165.0, Hermes Agent v0.23.1, OpenClaw 2026.10.6, Pi 1.5.0 (+more) | Plain harness scoreboards & cost | [Note](2026-12-12-gpt-6.3-astra-scoreboard.md) |

### `gpt-6.2-sol` (16 benchmark folders, 6 journal notes)

**Journal notes:** [2026-12-07: 2026-12-07-review-proven-bugs](2026-12-07-review-proven-bugs.md) · [2026-12-06: 2026-12-06-owner-identity-and-return-memory](2026-12-06-owner-identity-and-return-memory.md) · [2026-12-04: 2026-12-04-context-folding](2026-12-04-context-folding.md) · [2026-11-30: 2026-11-30-rules-skills-and-mcp-at-scale](2026-11-30-rules-skills-and-mcp-at-scale.md) · [2026-11-16: 2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md) · [2026-11-09: 2026-11-09-gbrain-access-leaks](2026-11-09-gbrain-access-leaks.md)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-12-07 | [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) | Claude Code (unpinned legacy), Codex (unpinned legacy), gstack /review | Code review & workflow compliance | [Note](2026-12-07-review-proven-bugs.md) |
| 2026-12-07 | [2026-11-30-context-folding](../benchmarks/2026-11-30-context-folding/report.md) | OpenClaw 2026.11.12 | Context management & prompt cuts | [Note](2026-12-04-context-folding.md) |
| 2026-12-06 | [2026-12-06-owner-identity-b2](../benchmarks/2026-12-06-owner-identity-b2/report.md) | gbrain v0.60.809.0 (host harnesses unpinned legacy) | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-04 | [2026-12-always-on-engineer](../benchmarks/2026-12-always-on-engineer/report.md) | Claude Code 2.1.322, Codex 0.172.0, gbrain v0.60.789.0, gbrain v0.60.798.0 (+more) | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-03 | [2026-12-return-to-project](../benchmarks/2026-12-return-to-project/report.md) | Claude Code 2.1.312, Codex 0.165.0, QM main@d700336b, gbrain v0.60.787.0 (+more) | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-02 | [2026-11-21-owner-identity](../benchmarks/2026-11-21-owner-identity/report.md) | gbrain v0.60.782.0 (host harnesses unpinned legacy) | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-30 | [2026-11-mcp-at-scale](../benchmarks/2026-11-mcp-at-scale/report.md) | Claude Code 2.1.328, Codex 0.170.0, Hermes Agent v2026.9.24, OpenClaw 2026.11.5 (+more) | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-29 | [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, Pi 1.5.0 (+more) | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-29 | [2026-11-26-gstack-cheap-model](../benchmarks/2026-11-26-gstack-cheap-model/report.md) | Hermes Agent v0.23.1, Hermes Agent v2026.9.24, OpenClaw 2026.10.6, gstack 1.104.0.0 | Code review & workflow compliance | Inventory only |
| 2026-11-28 | [2026-12-c2-standing-rules](../benchmarks/2026-12-c2-standing-rules/report.md) | gbrain v0.60.781.0 (host harnesses unpinned legacy) | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-28 | [2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md) | QM main@77024e79 | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-28 | [2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md) | Claude Code 2.1.328, Codex 0.170.0, Codex 0.171.0, Hermes Agent v2026.9.24 (+more) | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-27 | [2026-11-24-gbrain-first-wow](../benchmarks/2026-11-24-gbrain-first-wow/report.md) | Claude Code 2.1.312, Codex 0.165.0 | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-26 | [2026-11-09-gbrain-access-leaks](../benchmarks/2026-11-09-gbrain-access-leaks/report.md) | gbrain v0.60.764.0 (host harnesses unpinned legacy) | Shared memory security & access control | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-24 | [2026-11-20-h10-rule-placement-rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-23 | [2026-11-21-shared-brain-access](../benchmarks/2026-11-21-shared-brain-access/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Shared memory security & access control | [Note](2026-11-09-gbrain-access-leaks.md) |

### `gpt-6.1-sol` (26 benchmark folders, 6 journal notes)

**Journal notes:** [2026-12-07: 2026-12-07-review-proven-bugs](2026-12-07-review-proven-bugs.md) · [2026-11-30: 2026-11-30-rules-skills-and-mcp-at-scale](2026-11-30-rules-skills-and-mcp-at-scale.md) · [2026-11-16: 2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md) · [2026-11-09: 2026-11-09-gbrain-access-leaks](2026-11-09-gbrain-access-leaks.md) · [2026-11-07: 2026-11-07-frontier-harness](2026-11-07-frontier-harness.md) · [2026-11-06: 2026-11-06-qm-s1-edition](2026-11-06-qm-s1-edition.md)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-12-02 | [2026-11-10-gstack-skill-ablation](../benchmarks/2026-11-10-gstack-skill-ablation/results/README.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24 | Code review & workflow compliance | Inventory only |
| 2026-11-30 | [2026-11-06-qm-s1-edition](../benchmarks/2026-11-06-qm-s1-edition/correction/README.md) | QM main@90e4ced7, gstack 6cf00aee | Code review & workflow compliance | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | Pi 1.5.0, Hermes Agent v2026.9.24, Hermes Agent v0.23.1, OpenClaw 2026.10.6 (+more) | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-review-real-bugs](../benchmarks/2026-11-review-real-bugs/report.md) | Claude Code (unpinned legacy), OpenClaw (unpinned legacy), gstack /review | Code review & workflow compliance | [Note](2026-12-07-review-proven-bugs.md) |
| 2026-11-25 | [2026-11-09-particle-swap](../benchmarks/2026-11-09-particle-swap/report.md) | Pi 1.5.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6, DeepSeek Harness | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-09-failure-mining](../benchmarks/2026-11-09-failure-mining/report.md) | Meta-analysis (no new harness run) | Shared memory security & access control | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-25 | [2026-11-08-skill-resolver](../benchmarks/2026-11-08-skill-resolver/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-25 | [2026-11-07-frontier-harness](../benchmarks/2026-11-07-frontier-harness/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Plain harness scoreboards & cost | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-22 | [2026-11-17-gbrain-install](../benchmarks/2026-11-17-gbrain-install/results/README.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Memory, notes & owner attribution | Inventory only |
| 2026-11-19 | [2026-11-09-regression-canary](../benchmarks/2026-11-09-regression-canary/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, gbrain 0.60.593.0 (+more) | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-18 | [2026-11-10-gstack-delivery](../benchmarks/2026-11-10-gstack-delivery/results/README.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Code review & workflow compliance | Inventory only |
| 2026-11-15 | [2026-11-14-shared-bot-scope](../benchmarks/2026-11-14-shared-bot-scope/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Shared memory security & access control | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-08 | [2026-11-07-h10-instruction-placement](../benchmarks/2026-11-07-h10-instruction-placement/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-08 | [2026-11-06-prompt-archaeology-joint](../benchmarks/2026-11-06-prompt-archaeology-joint/report.md) | Claude Code 2.1.312, Codex 0.165.0, OpenClaw 2026.10.6 | Context management & prompt cuts | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-07 | [2026-11-06-harness-zero-h2h](../benchmarks/2026-11-06-harness-zero-h2h/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Context management & prompt cuts | Inventory only |
| 2026-11-07 | [2026-11-01-waterfall-frontier](../benchmarks/2026-11-01-waterfall-frontier/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Plain harness scoreboards & cost | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-06 | [2026-11-03-qm-s1-gstack-probe](../benchmarks/2026-11-03-qm-s1-gstack-probe/report.md) | Claude Code 2.1.210 | Code review & workflow compliance | Inventory only |
| 2026-11-06 | [2026-11-03-qm-c4-told-live](../benchmarks/2026-11-03-qm-c4-told-live/report.md) | QM v0.1.15, gbrain 0.60.546.0, gbrain 0.60.555.0, gbrain v0.60.555.0 | Memory, notes & owner attribution | Inventory only |
| 2026-11-06 | [2026-11-01-prompt-archaeology](../benchmarks/2026-11-01-prompt-archaeology/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 | Context management & prompt cuts | [Note](2026-11-06-qm-s1-edition.md) |
| 2026-11-06 | [2026-10-31-harness-zero-select](../benchmarks/2026-10-31-harness-zero-select/report.md) | Harness Zero (e3eee2c6ac13) | Context management & prompt cuts | Inventory only |
| 2026-11-05 | [2026-11-04-matrix-mu](../benchmarks/2026-11-04-matrix-mu/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Plain harness scoreboards & cost | [Note](2026-11-07-frontier-harness.md) |
| 2026-11-04 | [2026-11-01-installer-cc-codex](../benchmarks/2026-11-01-installer-cc-codex/report.md) | Claude Code 2.1.312, Codex 0.165.0, gbrain 0.60.554.0 | Shared memory security & access control | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-03 | [2026-11-02-qm-brain-native](../benchmarks/2026-11-02-qm-brain-native/PREREGISTRATION.md) | unpinned (legacy) | Memory, notes & owner attribution | Inventory only |
| 2026-11-03 | [2026-10-31-v03-opus-dev](../benchmarks/2026-10-31-v03-opus-dev/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6 | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-03 | [2026-10-29-v03-pilot](../benchmarks/2026-10-29-v03-pilot/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6, QM v0.1.15 | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-03 | [2026-10-29-v03-installer-dev](../benchmarks/2026-10-29-v03-installer-dev/report.md) | Hermes Agent v2026.9.24, OpenClaw 2026.10.6, gbrain 0.60.498.0 | Memory, notes & owner attribution | Inventory only |

### `gpt-6-astra` (2 benchmark folders, 1 journal notes)

**Journal notes:** [2026-11-16: 2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-12-02 | [2026-11-10-gstack-skill-ablation](../benchmarks/2026-11-10-gstack-skill-ablation/results/README.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24 | Code review & workflow compliance | Inventory only |
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | Pi 1.5.0, Hermes Agent v2026.9.24, Hermes Agent v0.23.1, OpenClaw 2026.10.6 (+more) | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |

## Google Models

### `gemini-4-neon` (6 benchmark folders, 5 journal notes)

**Journal notes:** [2026-12-14: 2026-12-14-simplify-278121](2026-12-14-simplify-278121.md) · [2026-12-14: 2026-12-14-execution-memory](2026-12-14-execution-memory.md) · [2026-12-13: 2026-12-13-ideal-harness-v2](2026-12-13-ideal-harness-v2.md) · [2026-12-08: 2026-12-08-gemini-neon-scoreboard](2026-12-08-gemini-neon-scoreboard.md) · [2026-12-06: 2026-12-06-owner-identity-and-return-memory](2026-12-06-owner-identity-and-return-memory.md)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-12-14 | [2026-12-simplify-278121](../benchmarks/2026-12-simplify-278121/report.md) | simplify-278121 reconciler (a9fcf607f7cd) | Orchestration & simplification | [Note](2026-12-14-simplify-278121.md) |
| 2026-12-14 | [2026-12-execution-memory](../benchmarks/2026-12-execution-memory/report.md) | execution-memory harness (e22d513d0109), gbrain #11746@7da23de9c1c3 | Memory, notes & owner attribution | [Note](2026-12-14-execution-memory.md) |
| 2026-12-13 | [2026-12-ideal-harness-v2](../benchmarks/2026-12-ideal-harness-v2/report.md) | Pi 1.5.0 | Stop-gates & layered harnesses | [Note](2026-12-13-ideal-harness-v2.md) |
| 2026-12-11 | [2026-12-always-on-engineer-w3](../benchmarks/2026-12-always-on-engineer-w3/report.md) | Claude Code 2.1.322, Gemini CLI 0.68.0, gbrain v0.60.832.0, gstack v1.109.3.0 | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-08 | [2026-12-gemini-neon-scoreboard](../benchmarks/2026-12-gemini-neon-scoreboard/report.md) | Gemini CLI 0.68.0, Hermes Agent v0.23.1, OpenClaw 2026.10.6, Pi 1.5.0 | Plain harness scoreboards & cost | [Note](2026-12-08-gemini-neon-scoreboard.md) |
| 2026-12-08 | [2026-12-always-on-engineer-w2](../benchmarks/2026-12-always-on-engineer-w2/report.md) | Claude Code 2.1.322, Gemini CLI 0.68.0, gbrain v0.60.809.0, gstack v1.109.0.0 | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |

### `gemini-4-carbon` (1 benchmark folders, 1 journal notes)

**Journal notes:** [2026-11-16: 2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | Pi 1.5.0, Hermes Agent v2026.9.24, Hermes Agent v0.23.1, OpenClaw 2026.10.6 (+more) | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |

### `gemini-4-hydrogen` (1 benchmark folders, 1 journal notes)

**Journal notes:** [2026-11-16: 2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | Pi 1.5.0, Hermes Agent v2026.9.24, Hermes Agent v0.23.1, OpenClaw 2026.10.6 (+more) | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |

## Budget, Open-Weight & Other Frontier Models

### `particle-1` (22 benchmark folders, 7 journal notes)

**Journal notes:** [2026-12-14: 2026-12-14-simplify-278121](2026-12-14-simplify-278121.md) · [2026-12-14: 2026-12-14-execution-memory](2026-12-14-execution-memory.md) · [2026-12-07: 2026-12-07-review-proven-bugs](2026-12-07-review-proven-bugs.md) · [2026-12-06: 2026-12-06-owner-identity-and-return-memory](2026-12-06-owner-identity-and-return-memory.md) · [2026-11-30: 2026-11-30-rules-skills-and-mcp-at-scale](2026-11-30-rules-skills-and-mcp-at-scale.md) · [2026-11-16: 2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md) · [2026-11-09: 2026-11-09-gbrain-access-leaks](2026-11-09-gbrain-access-leaks.md)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-12-14 | [2026-12-simplify-278121](../benchmarks/2026-12-simplify-278121/report.md) | simplify-278121 reconciler (a9fcf607f7cd) | Orchestration & simplification | [Note](2026-12-14-simplify-278121.md) |
| 2026-12-14 | [2026-12-execution-memory](../benchmarks/2026-12-execution-memory/report.md) | execution-memory harness (e22d513d0109), gbrain #11746@7da23de9c1c3 | Memory, notes & owner attribution | [Note](2026-12-14-execution-memory.md) |
| 2026-12-07 | [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) | Claude Code (unpinned legacy), Codex (unpinned legacy), gstack /review | Code review & workflow compliance | [Note](2026-12-07-review-proven-bugs.md) |
| 2026-12-06 | [2026-12-06-owner-identity-b2](../benchmarks/2026-12-06-owner-identity-b2/report.md) | gbrain v0.60.809.0 (host harnesses unpinned legacy) | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-04 | [2026-12-always-on-engineer](../benchmarks/2026-12-always-on-engineer/report.md) | Claude Code 2.1.322, Codex 0.172.0, gbrain v0.60.789.0, gbrain v0.60.798.0 (+more) | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-02 | [2026-11-21-owner-identity](../benchmarks/2026-11-21-owner-identity/report.md) | gbrain v0.60.782.0 (host harnesses unpinned legacy) | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-12-02 | [2026-11-10-gstack-skill-ablation](../benchmarks/2026-11-10-gstack-skill-ablation/results/README.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24 | Code review & workflow compliance | Inventory only |
| 2026-12-02 | [2026-10-30-laneb-tb2-replication](../benchmarks/2026-10-30-laneb-tb2-replication/PREREGISTRATION.md) | Claude Code 2.1.312 | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-30 | [2026-11-mcp-at-scale](../benchmarks/2026-11-mcp-at-scale/report.md) | Claude Code 2.1.328, Codex 0.170.0, Hermes Agent v2026.9.24, OpenClaw 2026.11.5 (+more) | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-29 | [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, Pi 1.5.0 (+more) | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-29 | [2026-11-26-gstack-cheap-model](../benchmarks/2026-11-26-gstack-cheap-model/report.md) | Hermes Agent v0.23.1, Hermes Agent v2026.9.24, OpenClaw 2026.10.6, gstack 1.104.0.0 | Code review & workflow compliance | Inventory only |
| 2026-11-28 | [2026-12-c2-standing-rules](../benchmarks/2026-12-c2-standing-rules/report.md) | gbrain v0.60.781.0 (host harnesses unpinned legacy) | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-28 | [2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md) | Claude Code 2.1.328, Codex 0.170.0, Codex 0.171.0, Hermes Agent v2026.9.24 (+more) | Rules, skills & MCPs at scale | [Note](2026-11-30-rules-skills-and-mcp-at-scale.md) |
| 2026-11-27 | [2026-11-24-gbrain-first-wow](../benchmarks/2026-11-24-gbrain-first-wow/report.md) | Claude Code 2.1.312, Codex 0.165.0 | Memory, notes & owner attribution | [Note](2026-12-06-owner-identity-and-return-memory.md) |
| 2026-11-26 | [2026-11-09-gbrain-access-leaks](../benchmarks/2026-11-09-gbrain-access-leaks/report.md) | gbrain v0.60.764.0 (host harnesses unpinned legacy) | Shared memory security & access control | [Note](2026-11-09-gbrain-access-leaks.md) |
| 2026-11-25 | [2026-11-review-real-bugs](../benchmarks/2026-11-review-real-bugs/report.md) | Claude Code (unpinned legacy), OpenClaw (unpinned legacy), gstack /review | Code review & workflow compliance | [Note](2026-12-07-review-proven-bugs.md) |
| 2026-11-25 | [2026-11-09-particle-swap](../benchmarks/2026-11-09-particle-swap/report.md) | Pi 1.5.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6, DeepSeek Harness | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-22 | [2026-11-17-gbrain-install](../benchmarks/2026-11-17-gbrain-install/results/README.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Memory, notes & owner attribution | Inventory only |
| 2026-11-19 | [2026-11-09-regression-canary](../benchmarks/2026-11-09-regression-canary/report.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, gbrain 0.60.593.0 (+more) | Benchmark calibration, canaries & tooling | Inventory only |
| 2026-11-18 | [2026-11-10-gstack-delivery](../benchmarks/2026-11-10-gstack-delivery/results/README.md) | Claude Code 2.1.312, Codex 0.165.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6 (+more) | Code review & workflow compliance | Inventory only |
| 2026-11-03 | [2026-11-02-qm-brain-native](../benchmarks/2026-11-02-qm-brain-native/PREREGISTRATION.md) | unpinned (legacy) | Memory, notes & owner attribution | Inventory only |
| 2026-10-31 | [2026-10-30-gstack-native-pilot](../benchmarks/2026-10-30-gstack-native-pilot/PREREGISTRATION.md) | Claude Code 2.1.312 | Code review & workflow compliance | Inventory only |

### `grok-4.7` (1 benchmark folders, 1 journal notes)

**Journal notes:** [2026-11-16: 2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | Pi 1.5.0, Hermes Agent v2026.9.24, Hermes Agent v0.23.1, OpenClaw 2026.10.6 (+more) | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |

### `muse-wonder` (1 benchmark folders, 1 journal notes)

**Journal notes:** [2026-11-16: 2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | Pi 1.5.0, Hermes Agent v2026.9.24, Hermes Agent v0.23.1, OpenClaw 2026.10.6 (+more) | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |

### `deepseek-v4.1-flash-1017` (2 benchmark folders, 1 journal notes)

**Journal notes:** [2026-11-16: 2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | Pi 1.5.0, Hermes Agent v2026.9.24, Hermes Agent v0.23.1, OpenClaw 2026.10.6 (+more) | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |
| 2026-11-25 | [2026-11-09-particle-swap](../benchmarks/2026-11-09-particle-swap/report.md) | Pi 1.5.0, Hermes Agent v2026.9.24, OpenClaw 2026.10.6, DeepSeek Harness | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |

### `kimi-k3.1-pro` (1 benchmark folders, 1 journal notes)

**Journal notes:** [2026-11-16: 2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | Pi 1.5.0, Hermes Agent v2026.9.24, Hermes Agent v0.23.1, OpenClaw 2026.10.6 (+more) | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |

### `glm-5.3` (1 benchmark folders, 1 journal notes)

**Journal notes:** [2026-11-16: 2026-11-16-frontier-shootout-and-fable](2026-11-16-frontier-shootout-and-fable.md)

| Date | Study folder | Harnesses (exact pin or legacy) | Theme | Journal note |
|---|---|---|---|---|
| 2026-11-27 | [2026-11-16-frontier-shootout](../benchmarks/2026-11-16-frontier-shootout/README.md) | Pi 1.5.0, Hermes Agent v2026.9.24, Hermes Agent v0.23.1, OpenClaw 2026.10.6 (+more) | Model shootouts & cost-quality trade-offs | [Note](2026-11-16-frontier-shootout-and-fable.md) |

## Other exact models

### `gpt-5.6-luna` (1 benchmark folders)

- 2026-11-03 [2026-11-02-qm-brain-native](../benchmarks/2026-11-02-qm-brain-native/PREREGISTRATION.md) (Memory, notes & owner attribution)

## Unpinned model string (legacy)

These legacy benchmark folders name model families in prose (such as Opus 5.5 or GPT-6.1 Sol) rather than pinning exact API model identifiers in a committed plan or receipt:

| Date | Study folder | Prose model mention | Journal note |
|---|---|---|---|
| 2026-12-02 | [2026-11-01-opus-gstack-follow](../benchmarks/2026-11-01-opus-gstack-follow/report.md) | unpinned (legacy: Opus 5.5 in prose) | [Note](2026-11-02-opus-gstack-steps-not-followed.md) |
| 2026-12-02 | [2026-11-03-investigate-gate](../benchmarks/2026-11-03-investigate-gate/report.md) | unpinned (legacy: Opus 5.5, GPT-6.1 Sol in prose) | [Note](2026-11-02-opus-gstack-steps-not-followed.md) |

## Observer, judge, calibration & housekeeping roles (not evaluated coding subjects)

These models appeared inside studies strictly as stop-gate observers, cross-family judges, calibration voters, or shipped harness housekeeping models. They are tracked separately so readers never confuse an observer or judge with an evaluated coding subject.

| Auxiliary role | Study folders |
|---|---|
| `claude-haiku-5-5 (compaction)` | [2026-11-30-context-folding](../benchmarks/2026-11-30-context-folding/report.md) |
| `claude-haiku-5-5 (housekeeping)` | [2026-11-01-prompt-archaeology](../benchmarks/2026-11-01-prompt-archaeology/report.md), [2026-11-01-waterfall-frontier](../benchmarks/2026-11-01-waterfall-frontier/report.md), [2026-11-03-qm-c4-told-live](../benchmarks/2026-11-03-qm-c4-told-live/report.md), [2026-11-03-qm-s1-gstack-probe](../benchmarks/2026-11-03-qm-s1-gstack-probe/report.md), [2026-11-04-matrix-mu](../benchmarks/2026-11-04-matrix-mu/report.md), [2026-11-06-harness-zero-h2h](../benchmarks/2026-11-06-harness-zero-h2h/report.md), [2026-11-06-prompt-archaeology-joint](../benchmarks/2026-11-06-prompt-archaeology-joint/report.md), [2026-11-08-skill-resolver](../benchmarks/2026-11-08-skill-resolver/report.md), [2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md), [2026-11-21-owner-identity](../benchmarks/2026-11-21-owner-identity/report.md), [2026-11-22-always-on-week](../benchmarks/2026-11-22-always-on-week/report.md), [2026-11-24-gbrain-first-wow](../benchmarks/2026-11-24-gbrain-first-wow/report.md), [2026-12-05-always-on-week-qm](../benchmarks/2026-12-05-always-on-week-qm/report.md), [2026-12-06-owner-identity-b2](../benchmarks/2026-12-06-owner-identity-b2/report.md), [2026-12-return-to-project](../benchmarks/2026-12-return-to-project/report.md) |
| `claude-sonnet-5-5 (housekeeping)` | [2026-11-21-owner-identity](../benchmarks/2026-11-21-owner-identity/report.md), [2026-11-22-always-on-week](../benchmarks/2026-11-22-always-on-week/report.md), [2026-11-24-gbrain-first-wow](../benchmarks/2026-11-24-gbrain-first-wow/report.md), [2026-12-05-always-on-week-qm](../benchmarks/2026-12-05-always-on-week-qm/report.md), [2026-12-06-owner-identity-b2](../benchmarks/2026-12-06-owner-identity-b2/report.md), [2026-12-return-to-project](../benchmarks/2026-12-return-to-project/report.md) |
| `deepseek-v4.1-flash-1017 (calibration)` | [2026-12-simplify-278121](../benchmarks/2026-12-simplify-278121/report.md) |
| `gemini-3-flash-preview (Gemini CLI housekeeping)` | [2026-12-gemini-neon-scoreboard](../benchmarks/2026-12-gemini-neon-scoreboard/report.md) |
| `gemini-4-carbon (pilot only, left out)` | [2026-11-21-qm-shootout-followup](../benchmarks/2026-11-21-qm-shootout-followup/README.md) |
| `gemini-4-neon (2026-11-25 check)` | [2026-11-review-real-bugs](../benchmarks/2026-11-review-real-bugs/report.md) |
| `gemini-4-neon (judge)` | [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) |
| `gemini-4-neon (observer)` | [2026-12-opus-stop-gate-52](../benchmarks/2026-12-opus-stop-gate-52/report.md) |
| `gpt-5.6-luna (QM housekeeping)` | [2026-12-gpt-6.3-astra-scoreboard](../benchmarks/2026-12-gpt-6.3-astra-scoreboard/report.md), [2026-12-openclaw-2026-12-10-astra](../benchmarks/2026-12-openclaw-2026-12-10-astra/report.md) |
| `gpt-5.6-luna (housekeeping)` | [2026-11-01-prompt-archaeology](../benchmarks/2026-11-01-prompt-archaeology/report.md), [2026-11-03-qm-c4-told-live](../benchmarks/2026-11-03-qm-c4-told-live/report.md), [2026-11-03-qm-s1-gstack-probe](../benchmarks/2026-11-03-qm-s1-gstack-probe/report.md), [2026-11-04-matrix-mu](../benchmarks/2026-11-04-matrix-mu/report.md), [2026-11-08-skill-resolver](../benchmarks/2026-11-08-skill-resolver/report.md), [2026-11-20-h10-rule-placement-rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md), [2026-11-21-owner-identity](../benchmarks/2026-11-21-owner-identity/report.md), [2026-11-24-gbrain-first-wow](../benchmarks/2026-11-24-gbrain-first-wow/report.md), [2026-11-26-gstack-cheap-model](../benchmarks/2026-11-26-gstack-cheap-model/report.md), [2026-12-06-owner-identity-b2](../benchmarks/2026-12-06-owner-identity-b2/report.md) |
| `gpt-6-astra (gold check)` | [2026-11-09-failure-mining](../benchmarks/2026-11-09-failure-mining/report.md) |
| `gpt-6-astra (judge)` | [2026-11-08-skill-resolver](../benchmarks/2026-11-08-skill-resolver/report.md), [2026-11-review-real-bugs](../benchmarks/2026-11-review-real-bugs/report.md) |
| `gpt-6.2-astra (judge)` | [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md), [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) |
| `gpt-6.3-astra (S6 judge)` | [2026-12-simplify-278121](../benchmarks/2026-12-simplify-278121/report.md) |
| `grok-4.7 (calibration)` | [2026-12-simplify-278121](../benchmarks/2026-12-simplify-278121/report.md) |
| `muse-spark-open (calibration)` | [2026-12-simplify-278121](../benchmarks/2026-12-simplify-278121/report.md) |
| `particle-1 (labeller)` | [2026-11-09-failure-mining](../benchmarks/2026-11-09-failure-mining/report.md) |
