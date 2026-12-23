# 2026-12-06: Plain project notes and a 9-line owner card beat stacked add-ons on returning work

- **Date:** 2026-12-06 (synthesizing the late-November and December returning-memory, owner-identity, and always-on series)
- **Study folders:** [2026-12-06-owner-identity-b2](../benchmarks/2026-12-06-owner-identity-b2/report.md), [2026-12-return-to-project](../benchmarks/2026-12-return-to-project/report.md), [2026-11-21-owner-identity](../benchmarks/2026-11-21-owner-identity/report.md), [2026-11-22-always-on-week](../benchmarks/2026-11-22-always-on-week/report.md), [2026-12-05-always-on-week-qm](../benchmarks/2026-12-05-always-on-week-qm/report.md), and [2026-12-always-on-engineer](../benchmarks/2026-12-always-on-engineer/report.md) (with [w2](../benchmarks/2026-12-always-on-engineer-w2/report.md) and [w3](../benchmarks/2026-12-always-on-engineer-w3/report.md))
- **Evaluated models (exact IDs):** `anthropic:claude-opus-5-5`, `openai:gpt-6.2-sol`, `google:gemini-4-neon`, `particle:particle-1` (plus Haiku/Sonnet/Luna housekeeping where shipped)
- **Harnesses & add-on versions:** Claude Code `2.1.312` and `2.1.322`, Codex `0.165.0` and `0.172.0`, Gemini CLI `0.68.0`, QM `main@d700336b` / `77024e79` / `bb78521e`; `gbrain` `v0.60.763.0` through `v0.60.832.0`; `gstack` `v1.105.3.0` through `v1.109.3.0`
- **Status / verdict:** `KEEP` plain project notes and the 9-line owner card; `CUT-CANDIDATE` for `gbrain v0.60.809.0` vs notes on owner attribution; `FIX-METHOD` on standalone importer, returning `gbrain v0.60.791.0`, and stacked `gstack + gbrain`

> **Correction, 2026-12-23:** the Codex results for returning to a project, owner identity, standing rules and first sessions here come from Codex `0.165.0`, which doesn't know GPT-6.2 Sol and ran it on generic fallback settings. They could be too high or too low. Codex `0.170.0` and later know the model. No measured number changed. [Full correction](../corrections/2026-12-23/README.md).

## 1. Question

When an agent returns to a coding project or imports multi-channel messages over days, do lightweight text instructions (plain project notes and a 9-line owner identity card) outperform or trail full `gbrain` and stacked `gstack + gbrain` integrations on factual recall, attribution accuracy, and cost per solved task?

## 2. What changed our mind

**Simple, always-visible files beat complex add-on stacks on returning coding work and owner attribution, whereas live-ingested `gbrain` won only in long cross-conversation chat memory.** Four concrete findings anchor this cluster:

- **Plain project notes gave +41 to +44 pp on returning coding projects ([2026-12-return-to-project](../benchmarks/2026-12-return-to-project/report.md)):** Writing decisions, failed approaches, promises, and open work into `CLAUDE.md`/`AGENTS.md` + `notes/` lifted return scores on 24 sealed Python tasks (72 pairs each) by **+43.5 pp `[+33.3, +53.7]`** on Codex + GPT-6.2 Sol (84.7% vs 41.2%; passing all 3 checks jumped from 0/72 to 57/72) and **+41.2 pp `[+28.2, +53.2]`** on Claude Code + Opus 5.5 (78.7% vs 37.5%; passing all 3 checks rose from 3/72 to 52/72). Against notes, `gbrain v0.60.791.0` session import scored **-26.9 pp `[-38.0, -16.7]`** on Codex (57.9% vs 84.7%) at 2.06x per-trial cost and gave no clear gain on Claude Code (+0.9 pp `[-7.4, +10.2]`, 71 pairs).
- **A 9-line owner card lifted owner recall +9.9 pp ([2026-12-06-owner-identity-b2](../benchmarks/2026-12-06-owner-identity-b2/report.md)):** Naming the owner's aliases and identifiers raised owner recall **+9.9 pp `[+6.0, +13.7]`** across Opus 5.5 harnesses on the 42 import+chat tasks (of 48 total tasks including 6 session-capture tasks; Holm `p = 0.0010`), driven by Claude Code (**+27.3 pp**, from 128/258 [49.6%] to 197/256 [77.0%]). Plain notes with the card misattributed only 19/3,017 facts (0.63% `[0.2%, 2.0%]`), while the standalone `gbrain v0.60.809.0` importer recalled just **9/234 (3.8% `[0.7%, 19.0%]`)** owner facts per extraction model.
- **Stacking `gstack + gbrain` cost 1.50x to 3.87x without clear lift ([2026-12-always-on-engineer](../benchmarks/2026-12-always-on-engineer/report.md), [w2](../benchmarks/2026-12-always-on-engineer-w2/report.md), [w3](../benchmarks/2026-12-always-on-engineer-w3/report.md)):** Across 14 paired windows in wave 1, stacking both add-ons gave +1.0 pp `[-5.9, +8.7]` at **3.04x `[2.18, 3.89]`** cost per solve on Claude Code + Opus 5.5 and -4.1 pp `[-10.4, +1.4]` at **3.87x `[3.23, 4.82]`** on Codex + GPT-6.2 Sol. All three waves stopped at interim checks as `FIX-METHOD`.
- **Where live `gbrain` did win ([2026-11-22-always-on-week](../benchmarks/2026-11-22-always-on-week/report.md)):** Across a simulated multi-conversation week on Claude Code + Opus 5.5, `gbrain v0.60.763.0` with live ingestion passed **94/120** cross-conversation memory checks, roughly double a plain folder of memory files.

**Scope of this decision:** Ship plain project notes ([recipe](../recipes/project-memory-notes.md)) and the 9-line owner card ([recipe](../recipes/owner-identity-card.md)) as defaults for returning engineering work. Keep `gbrain` live ingestion for multi-conversation personal assistants, and fix the standalone importer and session-import latency/retrieval before recommending `gbrain` over project notes for returning codebases.

## 3. Observed behavior vs hypothesis

We expected structured session import (`gbrain`) and combined workflow + memory stacks (`gstack + gbrain`) to outperform flat markdown notes across multi-day engineering sessions.

Instead, event logs exposed three practical bottlenecks:

- **Silent non-triggering:** On day 8 of returning projects, Claude Code opened `/context-restore` in **0/24 trials** without an explicit startup trigger vs **68/72** with one.
- **Standalone extraction blind spots:** Without agent context or an owner card, `gbrain`'s standalone importer missed 96.2% of owner-specific facts (9/234 recalled).
- **Stacked token drag and runner fragility:** Combining `gstack` and `gbrain` multiplied cost per solve (1.50x to 3.87x) while two runner bugs truncated 104/150 runs in wave 1, forcing interim stops across all three always-on-engineer waves.

## 4. Model effect vs harness effect

- **Harness effect:** Putting structured project notes and a 9-line owner card directly into startup context worked across both Claude Code (Opus 5.5) and Codex (GPT-6.2 Sol), adding >40 pp to returning-project scores regardless of model family.
- **Harness-specific asymmetry:** Claude Code includes built-in auto-memory alongside notes and gained +27.3 pp from the owner card, whereas Codex lost -26.9 pp when replacing notes with `gbrain v0.60.791.0` session import.

## 5. Conditions & sample size

- **`2026-12-return-to-project`:** 24 sealed Python tasks, 72 paired comparisons per setup, Claude Code `2.1.312` (Opus 5.5), Codex `0.165.0` (GPT-6.2 Sol), QM `main@d700336b`, `gbrain v0.60.791.0`, `gstack v1.105.3.0`.
- **`2026-12-06-owner-identity-b2`:** 48 sealed tasks (38 file imports + 4 live group chats = 42 import+chat tasks, plus 6 session-capture tasks), Claude Opus 5.5 and GPT-6.2 Sol across Claude Code, Codex, OpenClaw, and QM `main@bb78521e` (`particle-1` and Hermes explicitly excluded per `report.md:31`), `gbrain v0.60.809.0` (with Haiku 5.5 / Opus 5.5 in standalone Row P extraction).
- **`2026-11-22-always-on-week` & `2026-12-05-always-on-week-qm`:** 120 cross-conversation memory checks over a simulated week (`gbrain v0.60.763.0`).
- **`2026-12-always-on-engineer` (w1, w2, w3):** Sequential-ticket multi-window studies on Claude Code `2.1.322`, Codex `0.172.0` (w1), QM (w1), and Gemini CLI `0.68.0` (w2/w3) with Opus 5.5, GPT-6.2 Sol (w1), and Gemini 4 Neon (w2/w3); all stopped at interim looks.

## 6. Limitations

- **Secondary contrasts in returning-project notes:** The +43.5 pp and +41.2 pp notes-vs-none numbers were secondary comparisons, and Claude Code's notes run also had built-in auto-memory active.
- **No notes-without-card control in `owner-identity-b2`:** Misattribution (0.63%) was measured on plain notes *with* the owner card, not without it.
- **Truncated always-on-engineer windows:** Two runner bugs truncated 104/150 runs in wave 1, so the 14-window interim checks cannot establish behavior over full uninterrupted weeks.

## 7. Counterexamples & nulls

- **Live-ingested `gbrain` beat plain folders over a simulated week:** In `2026-11-22-always-on-week`, `gbrain v0.60.763.0` passed 94/120 checks (~2x plain memory folders) on Claude Code + Opus 5.5, showing that continuous multi-thread chat ingestion is a very different regime from returning to a single coding repo.
- **Claude Code `gbrain` vs notes null on return-to-project:** Unlike Codex (-26.9 pp), Claude Code showed no clear difference between `gbrain` import and notes (+0.9 pp `[-7.4, +10.2]`, 71 pairs).

## 8. Pinned evidence & reproduction

- **Frozen commits:** `ab4aed90` / PR #13 (`2026-12-return-to-project`), `b8295c17` / PR #38 (`2026-12-06-owner-identity-b2`), `c16884d9` (`2026-11-22-always-on-week`), `9d426e83` / PR #46 (`2026-12-05-always-on-week-qm`), `8723d781` / PR #21, `fbadda20` / PR #52, `b65f963f` / PR #62 (`always-on-engineer` waves 1 to 3).
- **(a) Checking archived results & verify status (offline, keyless, $0):**
  ```sh
  bun run verify --run 2026-12-return-to-project
  bun run verify --run 2026-12-06-owner-identity-b2
  bun run verify --run 2026-11-22-always-on-week
  bun run verify --run 2026-12-always-on-engineer
  ```
  Note exact offline verify scope (none of these four recipes rebuilds published summary tables from public files yet): `2026-12-return-to-project` runs only its statistics self-test (`scripts/return-analysis.py --check`, `self_check: true`) while raw sealed trials stay encrypted under procedural custody; `2026-12-06-owner-identity-b2`, `2026-11-22-always-on-week`, and `2026-12-always-on-engineer` have empty-step recipes that print `CAN'T REBUILD` (inspect each folder's committed `sealed-results/export.json`, `custodian-aggregates.json`, or `results/` directly).
- **(b) Rerunning the underlying model experiments (paid API, live execution):**
  Requires live model API credentials, the pinned `gbrain` and `gstack` builds, and access to the sealed banks (or public dev mirrors). See each study folder's `reproduce.md` and `PREREGISTRATION.md`.

## 9. Corrections & linked updates

- **Later execution-memory confirmation (2026-12-14):** [2026-12-14: Execution memory](2026-12-14-execution-memory.md) independently reinforced this pattern on 2,700 trials, where a curated `LESSONS.md` file beat both keyword search and a newer `gbrain` build.
- **Standing rules across harnesses:** [2026-12-c2-standing-rules](../benchmarks/2026-12-c2-standing-rules/report.md) tested loading approved standing rules at session start across harnesses (kept opt-in). No post-publication errata recorded as of 2026-12-16.

## 10. Next test

Repair the standalone `gbrain` importer (raising owner recall from 3.8%) and re-test `gbrain` session import against plain `notes/` on Codex once retrieval latency and startup-trigger ergonomics are fixed, plus run an untruncated always-on-engineer cohort after resolving the runner truncation bugs.
