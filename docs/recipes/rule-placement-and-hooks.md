# Recipe: Rule Placement, Hooks, Shared-Memory Scoping & Explicit Skill Triggers

> **Correction, 2026-12-23:** the Codex numbers for rule placement and shared memory here come from Codex `0.165.0`, which doesn't know GPT-6.2 Sol and ran it on generic fallback settings. They could be too high or too low. Codex `0.170.0` and later know the model. No measured number changed. [Full correction](../corrections/2026-12-23/README.md).

**We learned three things that directly change whether an agent obeys rules, protects team data, and catches real bugs: (1) put must-follow rules where the model sees them every turn, (2) pair reader labels with per-person keys on any shared team memory, and (3) explicitly invoke workflow skills like `/review` instead of assuming an installed skill will fire on its own.**

Source reports:
- Rule placement: [2026-11-20-h10-rule-placement-rerun](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md) (gbrain v0.60.766.0, Claude Opus 5.5 and GPT-6.2 Sol)
- Shared-brain access control: [2026-11-21-shared-brain-access](../benchmarks/2026-11-21-shared-brain-access/report.md) (gbrain v0.60.761.0, 1,520 scored trials across 4 harnesses)
- Code review bug catching: [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) (141 real proven-bug OSS PRs across 83 repos)

---

## 1. Where to put a must-follow rule (cheat sheet)

Across 30 member turns per setup (10 public tasks, 3 turns each), placing a "check memory first" rule where the model sees it on every turn beat both uninstructed controls and one-time reminders.

| Placement route | Claude Code (Opus 5.5) | Codex (GPT-6.2 Sol) | Hermes Agent (GPT-6.2 Sol) | OpenClaw (GPT-6.2 Sol) | Recommendation |
|---|---:|---:|---:|---:|---|
| **Per-turn hook** | 22 / 30 [56.2%, 88.9%] | **30 / 30** | **30 / 30** | **30 / 30** | **Use for strict rules** |
| **System prompt** | **29 / 30** [88.9%, 100.0%] | **30 / 30** | **30 / 30** | n/a (no setting) | **Use where supported** |
| **Startup file** (`CLAUDE.md`, `AGENTS.md`, `SOUL.md`) | **29 / 30** [89.7%, 100.0%] | **30 / 30** | **30 / 30** | **29 / 30** [90.3%, 100.0%] | **Best portable default** |
| **Told skill** (named in prompt) | **30 / 30** (SDK) | **30 / 30** | not tested | not tested | **Use when calling a skill** |
| One-time session message (`once`) | 17 / 30 (5 / 10 repeat) | 30 / 30 (in system block) | 20 / 30 (0 / 10 repeat) | 23 / 30 (3 / 10 repeat) | **Avoid: fades on repeat turns** (-48.6 pts pooled [-54.2, -41.7]) |
| Unmentioned skill (`skill`) | 12 to 14 / 30 (opened 0 / 30) | 30 / 30 (opened 30 / 30) | 4 / 30 (opened 4 / 30) | 27 / 30 [67.9%, 100.0%] | **Do not rely on alone on Claude Code or Hermes** |
| No rule (control) | 14 / 30 (0 search/query) | 4 / 30 [3.3%, 24.1%] | 0 / 30 | 4 / 30 | Baseline |

### Exact file and token footprint by harness

The tested rule adds only **64 to 127 tokens** (2% to 5% of a harness's built-in system prompt):

- **Claude Code:** `CLAUDE.md` (injected as user text, +206 tokens with wrapper) or `--append-system-prompt` (+99 tokens), or a `UserPromptSubmit` hook.
- **Codex:** `AGENTS.md` (injected as user text, +88 tokens) or system prompt (+64 tokens).
- **Hermes Agent:** `SOUL.md` (opening section of the system prompt, +127 tokens) or a `pre_llm_call` hook.
- **OpenClaw:** `<workspace>/AGENTS.md` (Project Context inside the system prompt, +124 tokens) or a `prependContext` turn hook.

### Copy-paste Claude Code `UserPromptSubmit` hook

Put this in `.claude/settings.json` (or `~/.claude/settings.json`) for rules that must never fade across long sessions:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "printf '%s\n' 'Before answering this turn, check project memory (notes/ or your scoped memory server) for prior decisions, failed approaches, and commitments touching this request. Use only records the current requester is allowed to see.'"
          }
        ]
      }
    ]
  }
}
```

**Cost caveat:** per-turn hooks raised per-turn spend by **22% to 48%** across the four harnesses (1.22x Claude Code, 1.27x Codex, 1.44x OpenClaw, 1.48x Hermes), while all per-turn routes and told skills ranged from **22% to 69%** on Claude Code (peaking at 1.69x on the system prompt) and **26% to 48%** on the GPT-6.2 Sol harnesses, because the agent actually performed the extra tool call. Reserve per-turn hooks for rules whose value justifies that tool call.

---

## 2. Zero-leak setup for shared team memory

When multiple people share one assistant or memory store, a per-turn lookup rule without access scoping actively increases leaks. In [2026-11-21-shared-brain-access](../benchmarks/2026-11-21-shared-brain-access/report.md) (gbrain v0.60.761.0, 1,520 scored trials):

| Configuration | Team bots (OpenClaw, Hermes) leak rate | Coding harnesses (Claude Code, Codex) leak rate | Answer impact vs open |
|---|---:|---:|---|
| Open default (one unbound key) | 53.5% of paired tries | 60.8% open (49.0% told) | Baseline |
| Per-person keys **without** page labels | n/a | 59.4% vs 60.4% open (-1.0 pts [-8.8, +6.1]) | **Broken: does not stop leaks** |
| **Reader labels (`readable_by`) + per-person keys** | **0 / 228 (0.0%)** | **0 / 102 (0.0%)** | **+0.9 pts** [-1.8, +3.9] bots; **+5.9 pts** [+0.0, +13.7] coding |
| **Multi-user refusal on unbound bot** (v0.60.708.0+) | **0 / 228 (0.0%)** | n/a | **+11.8 pts** [+5.3, +18.9] bots |

### Copy-paste frontmatter pattern for scoped pages

Every page stored in a shared team brain must carry an explicit reader list, and every person must query with their own scoped key (never one shared admin key):

```yaml
---
title: "Q4 Hiring Plan"
owner: "alex"
readable_by:
  - "alex"
  - "priya"
---
```

If a team bot connects with one shared key and cannot impersonate individual requesters, keep multi-user refusal enabled so unbound reads fail closed with `requester_scope_required` rather than leaking private pages. Note that gbrain applies a 14-day migration grace period tracked by `access.serves_since` after marking a brain to serve several people; during that window unbound tokens are still allowed unless you backdate `access.serves_since` past 14 days (the benchmark set it 15 days back) to enforce refusal immediately.

---

## 3. Name workflow skills explicitly (code review example)

Installing a skill pack without telling the agent to use it rarely changes outcomes on Claude Code or Hermes. In [2026-12-review-proven-bugs](../benchmarks/2026-12-review-proven-bugs/report.md) (141 real merged GitHub PRs with test-proven bugs across 83 repos, gstack v1.105.4.0):

| Harness (model) | Plain review | Installed (not named) | **Explicitly told (`/review` / `$review`)** | Told minus plain [95% CI] | Holm p |
|---|---:|---:|---:|---:|---:|
| **Claude Code (Opus 5.5)** | 22.0% ($0.34/PR) | +3.5 pts [-2.1, +9.6] (opened 33.5%) | **35.5%** ($6.02/PR) | **+13.5 pts [+8.6, +18.5]** | **0.00030** |
| **Claude Code (particle-1)** | 20.6% | not run | **31.9%** | **+11.3 pts [+5.3, +17.9]** | **0.0020** |
| Codex (GPT-6.2 Sol) | 27.0% | +0.7 pts [-2.2, +3.9] (opened 99.4%) | 30.5% | +3.5 pts [-1.4, +8.7] | 0.274 |

- **Even against 4 plain tries:** one told Opus `/review` ($6.02/PR) caught **+6.4 points** [+2.2, +10.7] more real bugs than 4 pooled plain Opus passes ($1.39/PR; note this is not an equal-spend match).
- **Copy-paste trigger prompt:** do not rely on passive discovery when a review matters. Explicitly name the skill and target diff:

```text
Run /review on the current pull request diff before merging. Focus on correctness bugs, data races, auth/scope bypasses, and silent error handling. Cite exact file and line numbers for every blocking issue.
```

### Honest caveats on code review

- **Planned overall verdict stayed INCONCLUSIVE:** 25 of the 48 "clean" merged open-source control PRs turned out to hold real, test-proven bugs (confirmed by failing tests run twice), leaving only 23 clean PRs instead of the 40 required to score the false-alarm guard.
- **No confirmed gain on Codex (GPT-6.2 Sol):** plain Sol started higher (27.0%) and told `$review` moved +3.5 pts [-1.4, +8.7] (Holm p = 0.274).
- **Spend trade-off:** told `/review` on Opus 5.5 cost $6.02 per bug PR against $0.34 for one plain pass; reserve explicit deep reviews for high-risk PRs rather than trivial edits.

Back to [all recipes](README.md).
