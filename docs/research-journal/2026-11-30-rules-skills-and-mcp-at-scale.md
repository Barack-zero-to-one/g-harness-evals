# 2026-11-30: Frontier models follow 97.5% of rules they actually receive and pick tools accurately up to 300 MCPs, but skills degrade sharply past 100

- **Date:** 2026-11-30 (synthesizing the late-November scaling series across rules files, instruction placement, skills, and MCP tools)
- **Study folders:** [2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md), [2026-11-20-h10-rule-placement-rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md) (and [2026-11-07-h10-instruction-placement](../benchmarks/2026-11-07-h10-instruction-placement/report.md)), [2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md) (and [2026-11-08-skill-resolver](../benchmarks/2026-11-08-skill-resolver/report.md)), [2026-11-mcp-at-scale](../benchmarks/2026-11-mcp-at-scale/report.md)
- **Evaluated models (exact IDs):** `anthropic:claude-opus-5-5`, `openai:gpt-6.2-sol`, `openai:gpt-6.1-sol`, `particle:particle-1`
- **Harnesses & versions:** Claude Code `2.1.312` and `2.1.328`, Codex `0.165.0`, `0.170.0`, and `0.171.0`, Hermes Agent `v2026.9.24` and `v0.23.2`, OpenClaw `2026.10.6` and `2026.11.5`, Pi `1.5.0` and `1.5.2`, QM `main@8dd67953` / `main@77024e79` / `main@90e4ced7`; `gbrain` `v0.60.547.0` through `v0.60.766.0`
- **Status / verdict:** `KEEP` per-turn hooks/startup/SOUL placement and deferred MCP tool search; `FIX-METHOD` on `gbrain` skill resolver (stays opt-in) and `gbrain` starter/verbs MCP surfaces on Codex/OpenClaw

> **Correction, 2026-12-23:** the Codex results for rule placement and skills here come from Codex `0.165.0`, which doesn't know GPT-6.2 Sol and ran it on generic fallback settings. They could be too high or too low. Codex `0.170.0` and later know the model. No measured number changed. [Full correction](../corrections/2026-12-23/README.md).

## 1. Question

How far can you scale a harness's rules file (up to 160 KB), skill catalog (100 to 1,500 skills), and connected MCP servers (30 to 300 tools) before agents stop obeying instructions or stop picking the right tool, and where do those breakdowns actually happen?

## 2. What changed our mind

**Across 46,000+ counted trials, almost every "model ignored my rules" or "too many MCP tools" failure turned out to be a harness delivery bug, whereas large skill catalogs genuinely collapse without a resolver.**

- **Rules files up to 160 KB ([2026-11-19-rules-at-scale](../benchmarks/2026-11-19-rules-at-scale/report.md), 2,160 trials):** On Opus 5.5 and GPT-6.2 Sol, planted rules that reached the model whole were followed **97.5% of the time (8,258/8,473)** vs **2.4% (15/633)** when truncated or unread. Of 858 missed rule checks, **618 never reached the model**: Codex silently drops `AGENTS.md` past **32 KB** (-50.6 pp at 160 KB; hook restores +51.0 pp), OpenClaw drops the middle past **20,000 chars** (-32.5 pp; hook restores +35.1 pp), and QM on Opus opened a repo's `AGENTS.md` in only **5/36 trials** (10.6% follow vs 95.2% to 99.5% when placed in QM's SOUL up to 97,988 chars). Moving must-follow rules into folder files (`split`) *hurt* Opus (Claude Code -16.2 pp, Pi -32.4 pp).
- **Rule placement ([2026-11-20-h10-rule-placement-rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md), 360 trials):** Putting a must-follow rule in a per-turn hook, system prompt, or startup file reached **29 to 30 of 30 turns** on GPT-6.2 Sol (vs 0 to 4/30 with no rule). One-time session rules faded on repeat turns (Hermes 0/10, OpenClaw 3/10), and untold skills went unopened on Claude Code (0/30 skill bodies loaded) and Hermes (4/30).
- **MCP tools from 30 to 300 ([2026-11-mcp-at-scale](../benchmarks/2026-11-mcp-at-scale/report.md), 21,392 trials):** Every harness held **92.9% to 99.2%** right-tool accuracy at 300 tools with default deferred/search loading. Forcing Claude Code's tool search off (`ENABLE_TOOL_SEARCH=false`) dropped accuracy from **96.6% to 85.4%** and doubled cost ($0.240 vs $0.117/req), while Pi sending all schemas (`direct`) cost 7x more ($0.93 vs $0.13/req). For `gbrain`, only the full 173-tool surface worked on Codex and OpenClaw (which called `request_tools` to widen starter/verbs surfaces yet almost never called the unlocked tools: 0/131 on OpenClaw, 13/131 on Codex).
- **Skills from 100 to 1,500 ([2026-11-skills-at-scale](../benchmarks/2026-11-skills-at-scale/report.md), 22,062 trials):** Native skill discovery collapsed from 100 to 1,500 skills (dropping 19 to 59 pp down to just **20% to 28%** target opens at 1,500 skills). `gbrain v0.60.766.0`'s skill resolver restored **+12.4 to +15.5 pp** on every harness (pins added +9.2 pp `[+1.3, +17.2]`), but failed harm bars on every harness and fired suggestions on **24% to 48%** of requests needing no skill, keeping it opt-in (`FIX-METHOD`).

**Scope of this decision:** Keep must-follow rules inside each harness's actually-sent region (Codex first 32 KB, OpenClaw head/tail under 20,000 chars, QM SOUL under 100,000 chars, or a per-turn hook), leave deferred MCP tool search enabled, serve `gbrain`'s full MCP surface on Codex/OpenClaw, and keep `gbrain`'s skill resolver opt-in until its no-skill gate is fixed.

## 3. Observed behavior vs hypothesis

Conventional wisdom assumed long rules files and 300 MCP tools drown frontier models in context distraction. Proxy request inspection flipped that diagnosis: frontier models (`claude-opus-5-5` and `gpt-6.2-sol`) obeyed 97.5% of rules that actually arrived in the HTTP payload up to 160 KB (paying extra token cost of +$0.08 to +$0.44/trial rather than losing accuracy) and picked the right MCP tool >92.9% of the time at 300 tools when deferred loading stayed on. The real failure modes were silent harness truncation (Codex/OpenClaw), skipped file reads (QM repo `AGENTS.md` on Opus, folder `split` files), non-reloading dynamic tool surfaces (Codex/OpenClaw on `gbrain` starter/verbs), and uncalibrated skill-resolver thresholds at 1,500 skills.

## 4. Model effect vs harness effect

- **Harness effect (frontier models):** Truncation cutoffs, startup-file reading, hook injection, and deferred tool search explained 72% of missed rules (618/858) and almost all MCP cost/widening differences on Opus 5.5 and GPT-6.2 Sol.
- **Sharp model-tier split (`particle-1`):** Low-cost `particle-1` behaved completely differently on rules files. Even when Pi and Hermes delivered every rule whole, `particle-1` lost **17 to 23 pp** of rule compliance at just 8 KB and **50 to 65 pp** from 28 KB upward (and dropped 64 to 83 pp for middle/end rules vs top rules). Yet on MCP tool selection up to 300 tools, `particle-1` held 96.2% to 98.3% right-tool accuracy.

## 5. Conditions & sample size

- **`rules-at-scale`:** 2,160 trials, 36 real bug-fix tasks, 9 setups (Opus 5.5, GPT-6.2 Sol, Particle-1; Claude Code, Codex, Hermes, OpenClaw, Pi, QM).
- **`h10-rule-placement-rerun`:** 360 trials, 10 public v0.3.1 dev tasks (30 member turns, 10 repeat turns), `gbrain v0.60.766.0`, Opus 5.5 and GPT-6.2 Sol.
- **`mcp-at-scale`:** 21,392 trials (plus 3,488 exploratory QM trials), 30/75/150/300 realistic MCP tools + 120 gbrain requests (55 unpassable in synthetic container, documented transparently).
- **`skills-at-scale`:** 22,062 trials (20,910 skill requests across 100/351/700/1,500 skills + 1,152 graded tasks), `gbrain v0.60.766.0`.
- **Grading:** Deterministic server logs, proxy captures, and repo checks across all four studies; zero model judges on primary outcomes.

## 6. Limitations

- **Synthetic MCP/skill request suites:** Single-turn tool/skill selection benchmarks isolate routing mechanics rather than end-to-end coding quality (graded tasks in `skills-at-scale` sat at a ~6% floor, too hard to detect small harms).
- **Unpassable synthetic `gbrain` MCP items:** 55 of 120 `gbrain` MCP requests were refused by the synthetic container on every harness; per-surface rates rest on the 65 passable requests, and interim futility stops left the formal `gbrain` surface comparison with "no final recommendation".
- **QM `qm-top` layout deviation:** In `rules-at-scale`, QM's 97,988-char SOUL rotated rules top/middle/end rather than placing all six at top as planned, making QM's size ladder descriptive only.

## 7. Counterexamples & nulls

- **`particle-1` has no safe rules-file length:** Unlike frontier models (97.5% follow when delivered), `particle-1` degraded sharply even at 8 KB with 100% delivery.
- **QM + Sol short-SOUL dip:** On QM with GPT-6.2 Sol, the short SOUL scored *worse* (88.9%) than 8 KB to 98 KB SOULs (96.3% to 99.5%), driven by one skipped rule at the end of the short file for unknown reasons.
- **Codex native skill discovery at 100 to 351 skills:** Codex natively opened 87.1% at 100 skills and 71.2% at 351 skills, leaving almost no room for the skill resolver (+0.3 to +1.7 pp) until catalogs grew to 700 to 1,500 skills.
- **No hook lift on Claude Code / Hermes Opus when rules already fit:** Opus already followed 97% to 98% of rules there, so hooks gave +1.9 to +2.1 pp (not significant after Holm).

## 8. Pinned evidence & reproduction

- **Frozen commits:** `1477c840` (`2026-11-19-rules-at-scale`), `856d83ae` (`2026-11-20-h10-rule-placement-rerun`), `d656e304` (`2026-11-skills-at-scale`), `dc862922` (`2026-11-mcp-at-scale`).
- **(a) Reproducing the analysis from archived results (offline, keyless, $0):**
  ```sh
  bun run verify --run 2026-11-19-rules-at-scale
  bun run verify --run 2026-11-mcp-at-scale
  bun run verify --run 2026-11-20-h10-rule-placement-rerun --fetch-archives
  bun run verify --run 2026-11-skills-at-scale
  ```
  `2026-11-19-rules-at-scale` and `2026-11-mcp-at-scale` rebuild published tables offline directly (`MATCH`, 0 API keys). `2026-11-20-h10-rule-placement-rerun` prints `ARCHIVED` unless `--fetch-archives` is passed. `2026-11-skills-at-scale` currently has an empty-step verify recipe and prints `CAN'T REBUILD` (inspect its frozen `report.md` and `results/` directly).
- **(b) Rerunning the underlying model experiments (paid API, live execution):**
  Requires live `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and `PARTICLE_API_KEY` credentials, Docker containers, and metered API calls. See each folder's `reproduce.md` and `PREREGISTRATION.md`.

## 9. Corrections & linked updates

- **Rules-at-scale rounding & QM ladder correction (2026-11-28):** Recorded in [2026-11-19-rules-at-scale/PREREGISTRATION.md](../benchmarks/2026-11-19-rules-at-scale/PREREGISTRATION.md#correction-after-the-results-2026-11-28-no-trial-affected) (marked QM ladders undecided and fixed 0.1-point double rounding).
- **Topic summary & recipe:** [findings/rule-placement/README.md](../../findings/rule-placement/README.md) and [docs/recipes/rule-placement-and-hooks.md](../recipes/rule-placement-and-hooks.md).

## 10. Next test

Re-evaluate `gbrain`'s skill resolver after recalibrating its catalog-size-dependent no-skill gate (driving false-trigger rate below 25% at 1,500 skills), and test whether a per-turn hook rescues `particle-1`'s rule-following collapse on long rules files.
