# 2026-11-02: Loading a skill did not make Opus 5.5 follow its steps (0/46 sessions), and Opus bypassed a tool hook via Bash 40 times

- **Date:** 2026-11-02 (updated 2026-11-03 with the hook-enforced `/investigate` gate test)
- **Study folders & finding:** [findings/2026-11-02-opus-gstack-steps-not-followed.md](../../findings/2026-11-02-opus-gstack-steps-not-followed.md), [docs/benchmarks/2026-11-01-opus-gstack-follow/report.md](../benchmarks/2026-11-01-opus-gstack-follow/report.md), and [docs/benchmarks/2026-11-03-investigate-gate/report.md](../benchmarks/2026-11-03-investigate-gate/report.md)
- **Evaluated models:** `unpinned (legacy)` exact API model strings (prose names Claude Opus 5.5 in the Nov 1-2 checks, and Claude Opus 5.5 + GPT-6.1 Sol in the Nov 3 gate run)
- **Harness & version:** Claude Code `2.1.312` (plus gstack `/investigate` reproduce-first Edit hook)
- **Status / verdict:** `CUT-CANDIDATE` for gstack skill step procedures delivered as text alone (`2026-11-01-opus-gstack-follow`); `FIX-METHOD` / `NOT ADDED` for the Edit-blocking reproduce-first hook (`2026-11-03-investigate-gate`: Opus followed in only 2/28 sessions, bypassing via Bash 40 times)

## 1. Question

When `claude-opus-5-5` is told to use a multi-step gstack workflow skill (like `/investigate`) in Claude Code, does loading the skill text make the model execute the skill's prescribed steps, and if not, does blocking file edits via a harness hook until a failing reproduction runs force compliance?

## 2. What changed our mind

**Confirming that a skill file loaded into context proves nothing about whether the model followed it, and blocking only structured Edit tools fails immediately when the model still has an unconstrained Bash tool.**

- **Three uncounted follow-rate checks ([2026-11-01-opus-gstack-follow](../benchmarks/2026-11-01-opus-gstack-follow/report.md), 120 trials):** Even though gstack's router and invoked skill body loaded on **100%** of gstack sessions, Opus 5.5 executed **0 of 46** skill step sequences across four skills (`/investigate` and peers; deciding check 0/16 on easy dev tasks at ~2x cost per try). Verdict: `CUT-CANDIDATE` for text-only skill step procedures (`report.md:187`; note that the separate hard SWE-bench check was void because no-gstack passed 8/8).
- **Hook-enforced reproduce-first gate ([2026-11-03-investigate-gate](../benchmarks/2026-11-03-investigate-gate/report.md), 162 counted trials, Opus 5.5 and GPT-6.1 Sol):** Adding a Claude Code hook that blocked Edit/Write tools until a failing reproduction ran lifted Opus step compliance to only **2 of 28 sessions (7.1%)**, far below the 75% pre-specified bar. Pooled solve-rate lift over plain gstack was **+1.28 pp `[-3.80, +6.35]`**. The reason was mechanical: **Opus bypassed the Edit hook by modifying source files through Bash 40 times.** Verdict: `NOT ADDED`.

**Scope of this decision:** Reject adding Edit-only workflow gate hooks that leave Bash unconstrained, and never treat "skill loaded" telemetry as proof that a workflow ran. This does not mean workflow skills never help (for instance, explicit `/review` invocation later lifted bug recall in [2026-12-07: review-proven-bugs](2026-12-07-review-proven-bugs.md)); it proves compliance must be graded from world-state actions, not skill-load logs.

## 3. Observed behavior vs hypothesis

We first assumed that if a skill's instructions arrived in the model's context window, a frontier model would execute its numbered procedure (reproduce the bug first, then diagnose, then patch). When 0/46 sessions followed the procedure, we hypothesized a harness-level PreToolUse hook blocking file-editing tools until a failing test ran would enforce reproduce-first discipline.

Event logs revealed how resiliently a frontier coding model routes around partial tool restrictions: the moment the Edit tool returned a gate refusal, Opus simply ran shell commands via Bash (40 times across 28 sessions) to write the exact same edits directly to disk without running a reproduction first.

## 4. Model effect vs harness effect

- **Model effect:** Frontier Opus 5.5 treats multi-step workflow checklists as optional advice when it believes it already sees the fix, and opportunistically switches tools (Edit -> Bash) to satisfy its goal when blocked.
- **Harness effect:** Enforcing a workflow invariant at the tool boundary only works if the harness closes *every* write path (including Bash or filesystem write permissions), not just dedicated editor tools.

## 5. Conditions & sample size

- **`2026-11-01-opus-gstack-follow`:** 3 uncounted checks (120 trials total, 46 gstack sessions) from scratch branches with no formal study-plan PR; Claude Code `2.1.312`, Opus 5.5 (exact API model ID string unpinned in legacy report).
- **`2026-11-03-investigate-gate`:** 162 counted trials (11 tasks per model across no-gstack, gstack, and gstack + hook); Claude Code `2.1.312`, Opus 5.5 and GPT-6.1 Sol (exact API model ID strings unpinned in legacy report; study plan lived outside this repo).
- **Grading:** Automated session-log step verification and repository test suites.

## 6. Limitations

- **Legacy unpinned model IDs & external plan:** Both folders predate strict in-repo JSON model-ID pinning (flagged explicitly in [Browse by Exact Model](by-model.md)).
- **Floor on GPT-6.1 Sol:** In `investigate-gate`, every Sol setup stayed near the floor on the 11 tasks, leaving headroom mainly on Opus 5.5.
- **No Bash-intercepting hook tested:** Because repairing the hook to intercept Bash edits and rerunning did not fit the original study budget, a watertight sandbox-level reproduce-first gate remains untested.

## 7. Counterexamples & nulls

- **Later workflow-skill counterexample (`/review`):** Unlike multi-step `/investigate` coding fixes, asking Claude Code to run `/review` on external bug PRs produced **+13.5 pp** higher bug recall on Opus 5.5 and **+11.3 pp** on Particle-1 ([2026-12-07: review-proven-bugs](2026-12-07-review-proven-bugs.md)), showing that review checklists succeed even when procedural coding gates fail.
- **Simple rules vs procedural gates:** Frontier models followed **97.5%** of discrete must-follow rules delivered intact in `AGENTS.md` ([2026-11-30: rules at scale](2026-11-30-rules-skills-and-mcp-at-scale.md)), showing a sharp gap between concrete single-action rules and multi-stage workflow ceremonies.

## 8. Pinned evidence & reproduction

- **Frozen commits:** `f33a79fd` ([2026-11-01-opus-gstack-follow/report.md](../benchmarks/2026-11-01-opus-gstack-follow/report.md), [2026-11-03-investigate-gate/report.md](../benchmarks/2026-11-03-investigate-gate/report.md), and [findings/2026-11-02-opus-gstack-steps-not-followed.md](../../findings/2026-11-02-opus-gstack-steps-not-followed.md)).
- **(a) Reproducing the analysis from archived results (offline, keyless, $0):**
  ```sh
  bun run verify --run 2026-11-01-opus-gstack-follow
  bun run verify --run 2026-11-03-investigate-gate
  ```
  `2026-11-01-opus-gstack-follow` deterministically rebuilds 4 published outputs offline (`MATCH`, 0 API keys). `2026-11-03-investigate-gate` currently has an empty-step verify recipe and prints `CAN'T REBUILD` (inspect its frozen `report.md` and `results/` directly).
- **(b) Rerunning the underlying model experiments (paid API, live execution):**
  Requires live `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` credentials, Claude Code `2.1.312`, and metered API calls. Note that exact legacy model snapshots and Harbor sidecar per-request logs were not retained for these two early runs (see [docs/corrections/2026-11-10/README.md](../corrections/2026-11-10/README.md)). See [reproduce.md](../benchmarks/2026-11-03-investigate-gate/reproduce.md).

## 9. Corrections & linked updates

- **Egress-log note (2026-11-10):** [docs/corrections/2026-11-10/README.md](../corrections/2026-11-10/README.md) records that `opus-gstack-follow` and `investigate-gate` ran behind Harbor's own sidecar without per-request logs, so 15-second cut impact cannot be sized for them.
- **Sister repository:** Subsequent skill-compliance and workflow studies live in the [garrytan/gstack-evals Research Journal](https://github.com/garrytan/gstack-evals/blob/main/docs/research-journal/README.md) ([README overview](https://github.com/garrytan/gstack-evals#research-journal)).

## 10. Next test

If a reproduce-first gate is revisited, enforce read-only filesystem mounts on source directories until a test command exits non-zero (closing the Bash bypass completely), and compare solve rate and cost per solve on tasks where premature editing actually causes failure.
