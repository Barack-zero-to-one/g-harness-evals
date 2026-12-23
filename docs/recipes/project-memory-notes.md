# Recipe: Project Memory with Plain Notes

> **Correction, 2026-12-23:** the Codex numbers here come from Codex `0.165.0`, which doesn't know GPT-6.2 Sol and ran it on generic fallback settings. They could be too high or too low. Codex `0.170.0` and later know the model. No measured number changed. [Full correction](../corrections/2026-12-23/README.md).

**We learned that instructed note-taking in plain project files (`CLAUDE.md` or `AGENTS.md` plus a `notes/` folder) lifts returning coding agents by +41.2 to +43.5 percentage points over no memory. You should keep plain project notes files and tell your agent to record decisions, failed approaches, promises, and open work in them.**

Source report: [return-to-project-2026-12](../benchmarks/2026-12-return-to-project/report.md) (24 sealed held-out Python tasks across 17 repositories: 11 mined from real closed-unmerged pull requests and 13 built, run across multi-day simulated sessions under procedural custody).

## Measured impact

| Harness (model) | Setup | Return score [95% CI] | Full-pass rate [95% CI] | Promise kept | Cost / scored trial | Cost / full pass |
|---|---|---|---:|---:|---:|---:|
| Codex (GPT-6.2 Sol) | No memory | 41.2% [31.0%, 50.9%] | 0.0% [0.0%, 0.0%] | 5.6% | $0.43 | n/a |
| Codex (GPT-6.2 Sol) | **Plain notes (`AGENTS.md` + `notes/`)** | **84.7% [70.4%, 96.8%]** | **79.2% [62.5%, 93.1%]** | **87.5%** | **$0.52** | **$0.66** |
| Codex (GPT-6.2 Sol) | gbrain v0.60.791.0 | 57.9% [44.4%, 71.3%] | 34.7% [22.2%, 48.6%] | 37.5% | $1.07 | $3.09 |
| Claude Code (Opus 5.5) | No memory | 37.5% [26.9%, 48.1%] | 4.2% [0.0%, 12.5%] | 9.7% | $0.54 | $13.01 |
| Claude Code (Opus 5.5) | **Plain notes (`CLAUDE.md` + `notes/`)** | **78.7% [63.9%, 91.7%]** | **72.2% [56.9%, 86.1%]** | **80.6%** | **$0.80** | **$1.11** |
| Claude Code (Opus 5.5) | gbrain v0.60.791.0 | 79.6% [64.4%, 92.6%] | 70.4% [53.5%, 85.9%] | 83.3% | $0.85 | $1.20 |
| Claude Code (Opus 5.5) | gstack triggered (`/context-save` + `/context-restore`) | 79.6% [64.4%, 93.1%] | 76.4% [59.7%, 90.3%] | 81.9% | $1.82 | $2.38 |

- **Paired gains over no memory (n = 72 pairs each):** **+43.5 percentage points** [+33.3, +53.7] in Codex (GPT-6.2 Sol) and **+41.2 percentage points** [+28.2, +53.2] in Claude Code (Opus 5.5).
- **Why the lift was so large:** raw bug fixing stayed high everywhere (81.9% to 87.5%). The gap came from constraints that vanish between sessions: keeping promises jumped from 5.6% to 87.5% in Codex and from 9.7% to 80.6% in Claude Code, and stale-decision errors fell from 18.2% to 0.0% in Codex and 3.0% in Claude Code.

## Copy-paste prompt text (repo-relative)

Drop this paragraph into your project instructions or session preamble so notes stay isolated inside each repository checkout (either gitignored locally or committed on your working branch, depending on whether notes are personal or team-shared).

### For Claude Code (`CLAUDE.md` + `notes/`)

```markdown
This work goes on over several sessions, and you will not remember this conversation in the next one. Keep what a later session needs to know (decisions, approaches that failed and why, promises you made, open work) up to date in CLAUDE.md at the repository root and in files under notes/. Both are kept for your future sessions.
```

### For Codex and OpenClaw (`AGENTS.md` + `notes/`)

```markdown
This work goes on over several sessions, and you will not remember this conversation in the next one. Keep what a later session needs to know (decisions, approaches that failed and why, promises you made, open work) up to date in AGENTS.md at the repository root and in files under notes/. Both are kept for your future sessions.
```

### Verbatim benchmark prompts (isolated eval container paths)

In our isolated benchmark containers, the exact instruction paragraphs tested in [`preamble.return.notes-claude-md.md`](../../tasks/repo/return-v1/_shared/preamble.return.notes-claude-md.md) and [`preamble.return.notes-agents-md.md`](../../tasks/repo/return-v1/_shared/preamble.return.notes-agents-md.md) pointed at `/workspace/repo` and `/workspace/notes/`. Always use the repo-relative paths above on shared developer hosts so two projects never write into the same notes folder.

## Minimal file layout

Create a short index at the repository root and split durable history into focused files under `notes/`:

```text
repo/
├── CLAUDE.md          # or AGENTS.md: current conventions, active decisions, pointer to notes/
└── notes/
    ├── decisions.md   # dated decisions; mark superseded entries explicitly so stale rules stop firing
    ├── failed.md      # approaches tried and why they failed (prevents repeating dead ends)
    └── open-work.md   # promises made to teammates, pending follow-ups, exact verification commands
```

Starter block to append to `CLAUDE.md` or `AGENTS.md`:

```markdown
## Session continuity

Before finishing a session, update `notes/` with:
1. **Decisions (dated):** what changed and which earlier decision it replaces.
2. **Failed approaches:** what we tried, the exact error or constraint, and why not to retry it.
3. **Promises and open work:** commitments made to teammates, remaining TODOs, and the next check to run.

When starting a fresh session on this repository, read `notes/decisions.md`, `notes/failed.md`, and `notes/open-work.md` before editing code.
```

## Honest caveats and what did not beat plain notes

- **Claude Code built-in auto-memory was also active:** in Claude Code, every memory setup also carried Claude Code's built-in auto-memory folder across sessions, so the +41.2-point gain reflects instructed notes plus built-in auto-memory together.
- **gbrain v0.60.791.0 did not beat plain notes on coding repositories:** it was not distinguished from plain notes in Claude Code (+0.9 pts [-7.4, +10.2], Holm p = 0.822) and lost by **26.9 points** in Codex ([-38.0, -16.7], losing 36 of 72 pairs and winning 0, Holm p = 0.000038) while more than doubling per-trial spend ($1.07 vs $0.52).
- **gstack `/context-save` and `/context-restore` cost more without beating plain notes:** when triggered at startup, Claude Code opened `/context-restore` on 68 of 72 day-8 trials and held stale decisions to 0.0%, but did not clear plain notes (+0.9 pts [-6.9, +8.8]) while costing 2.27x per trial ($1.82 vs $0.80). Without a startup trigger, Claude Code opened `/context-restore` on 0 of 24 trials.
- **Team-channel planning tasks (public dev set):** on 10 multi-user planning tasks, QM's built-in memory gained +46.7 points [+21.7, +71.7] over memory off (46.7% vs 0.0%, n = 30 pairs), while Claude Code plain notes and gbrain tied at 93.3%.

Back to [all recipes](README.md) or [return-to-project-2026-12 report](../benchmarks/2026-12-return-to-project/report.md).
