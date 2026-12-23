# Copy-Paste Recipes for AI Agent Harnesses

> **Correction, 2026-12-23:** the Codex numbers for project notes, rule placement and shared memory below come from Codex `0.165.0`, which doesn't know GPT-6.2 Sol and ran it on generic fallback settings. They could be too high or too low. Codex `0.170.0` and later know the model. No measured number changed. [Full correction](../corrections/2026-12-23/README.md).

**Four patterns that produced measurable, replicated gains in our frontier evaluations, ready to drop into your agent setup today.** Every number below comes from a merged public report in this repository, with 95% clustered bootstrap intervals (by task or repository per study) and honest limits.

## Quick index

| Recipe | Measured impact (95% interval) | When to use it | Source report |
|---|---|---|---|
| [Project memory with plain notes](project-memory-notes.md) | **+43.5 pts** [+33.3, +53.7] Codex (GPT-6.2 Sol) and **+41.2 pts** [+28.2, +53.2] Claude Code (Opus 5.5) over no memory (n = 72 pairs each) | Coding agents returning to a repository across multiple sessions | [return-to-project-2026-12](../benchmarks/2026-12-return-to-project/report.md) |
| [Plain owner identity card](owner-identity-card.md) | **+9.9 pts** [+6.0, +13.7] owner recall pooled on Opus 5.5 (Holm p = 0.0010), driven by **+27.3 pts** on Claude Code (49.6% to 77.0%); 0.63% false-owner rate with plain notes | Any assistant handling group chats, transcripts, or file imports | [owner-identity-b2-2026-12](../benchmarks/2026-12-06-owner-identity-b2/report.md) |
| [Deterministic context folding + `unfold(id)`](context-folding.md) | **-27% spend per trial** (0.73x [0.66, 0.80]) and **-28% cost per solve** (0.72x [0.63, 0.82]) at flat pass rate (+0.7 pts [-3.0, +4.5]); **0.48x** cost per solve and **+7.9 pts** [+0.7, +15.8] top-up (+6.6 [-1.3, +14.5] missing-as-fails bound) with `context_compact` on GPT-6.2 Sol | Long coding sessions hitting context limits | [context-folding](../benchmarks/2026-11-30-context-folding/report.md) |
| [Rule placement, hooks & explicit skill triggers](rule-placement-and-hooks.md) | **29 to 30 / 30** on GPT-6.2 Sol harnesses vs 0 to 4 / 30 uninstructed (Claude Code: 29/30 startup file or system prompt, 22/30 hook vs 14/30); **0 / 228** bot leaks and **0 / 102** coding leaks with reader labels + per-person keys; **+13.5 pts** Opus 5.5 / **+11.3 pts** particle-1 bug catches when explicitly told to run `/review` | Enforcing must-follow rules, scoping shared team memory, or invoking review skills | [rule-placement rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md), [shared-brain access](../benchmarks/2026-11-21-shared-brain-access/report.md), [review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) |

## How to use these playbooks

Each recipe follows the same four-part structure: the verified numbers and caveats, the exact prompt or configuration block tested in our evaluations, where to place it in each harness (Claude Code, Codex, OpenClaw, Hermes Agent, and QM), and what did not beat the plain baseline.

Before adopting a heavier memory service or skill pack, start with these plain, low-overhead patterns. For full harness rankings and what did not work yet, see the [front page](../../README.md) and the [interactive scoreboard](https://garrytan.github.io/g-harness-evals/).
