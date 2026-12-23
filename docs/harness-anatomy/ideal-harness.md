# Anatomy of the ideal agent harness

> **Correction, 2026-12-23:** the Codex numbers for project notes, rule placement and shared memory here come from Codex `0.165.0`, which doesn't know GPT-6.2 Sol and ran it on generic fallback settings. They could be too high or too low. Codex `0.170.0` and later know the model. No measured number changed. [Full correction](../corrections/2026-12-23/README.md).

An evidence-backed architectural blueprint synthesized from wire captures and controlled benchmarks across **Claude Code**, **Codex**, **Pi**, **Hermes Agent**, **OpenClaw**, **QM**, **Gemini CLI**, **Grok Build**, and **Muse Code**. Every quantitative claim below comes directly from committed public data in this repository (summarized deterministically in [teardowns.md](teardowns.md)).

## Key takeaways

- **We learned that smaller static prompt weight and clean cache prefixes often track lower cost per solve, though prompt size is not the only driver.** In standalone coding captures on the `si-01` prompt (no `world-mcp` server attached), Pi sends 2,203 estimated tokens on turn 1 (542 system, 747 tools) against 10,974 on Gemini CLI, while the five `world-mcp`-attached multi-user captures span 12,900 to 20,613 tokens. On Terminal-Bench 2.1 (`frontier-harness-2026-11`), Pi was cheapest on GPT-6.1 Sol ($0.23, comparators 1.35x to 2.18x) and showed no clear cost difference from Claude Code on Opus 5.5 ($0.63 vs $0.64, paired ratio 1.03x [0.85x, 1.34x]), with 0 raw harness errors (51 of 52 tasks scored; 2 Opus and 2 Sol trials exited before any model call on a leading-dash prompt and were classified as `infra_error` before the `--` guard fix, and provider safety stops terminate as `completed` or `timeout` on Pi rather than `harness_error`); on Gemini 4 Carbon (`frontier-shootout-2026-11`), however, Pi and Gemini CLI tied on token-priced cost at $1.59 per solve (1.00x [0.83x, 1.21x]; metered cost including unreturned-stream reservation charges was $2.55 on Gemini CLI vs $1.90 on Pi). Keeping the static prompt lean, exposing a narrow default tool set, and freezing the cached prefix across turns is our strongest design heuristic, not a proven isolated threshold.
- **We learned that simple files, context-folding mechanisms, and enforced hooks outperform passive prose skills and uncurated memory databases.** Plain markdown notes delivered +43.5 pts on Codex and +41.2 pts on Claude Code after days away; in separate OpenClaw 64K arms, deterministic folding cut cost per solve to 0.72x (pooled across Opus and Sol) and model-directed compaction cut it to 0.48x (Sol alone); and hooked triggers opened `/context-restore` on 68 of 72 trials vs 0 of 24 unhooked (reliable activation, though that save/restore arm did not beat plain notes: +0.9 pts [-6.9, +8.8] at 2.27x cost). You should persist big tool outputs to disk, wire hooks for must-follow rules, and add a live database only when multi-user channel ingestion demands it.
- **We learned that team safety and always-on recall are storage-layer engineering problems, not prompt-writing problems.** Refusing reads from unbound shared-bot connections (note: that setting blocked reads while still allowing writes, so write authorization must be enforced separately) or enforcing page-level `readable_by` labels paired with per-person keys (per-person keys alone on unlabelled pages in the Claude Code + Codex installer arms still exposed 59.4%) alongside SQL room filters drove private-fact read exposure from 53.5% down to 0 of 228 on bots and 0 of 2,781 DM recall items on QM, while QM's recall gap against live ingestion (16.7% vs 78.3%) traced to missing passive channel facts (48 of 60 passive-burst checks had no matching stored fact; across the whole replay, the headless runner left `channel_messages` empty). You should enforce read and write authorization with page-level visibility labels in the database before prompt assembly and extract channel facts out of band.

## Architecture at a glance

```mermaid
flowchart TB
  subgraph StaticPrefix["1. Stable cached prefix (frozen across turns)"]
    SYS["Lean system prompt (~500-1,500 tok)<br/>No timestamps, no directory dumps"]
    TOOLS["4-6 core tools (read, edit, write, bash)<br/>Deferred MCP with server contract preserved"]
    CARD["Short owner card + concise project notes<br/>No silent file truncation"]
  end

  subgraph ControlLoop["2. Turn control and context engine"]
    HOOK["Deterministic hooks and startup triggers<br/>(abstaining router, not passive prose)"]
    EXEC["Tool runner with &lt;untrusted_context&gt; wrapper<br/>Save &gt;2 KB outputs to disk with preview"]
    FOLD["Deterministic fold / unfold(id)<br/>+ model-callable context_compact at 85% cue"]
    WIRE["Provider wire guard<br/>Preserve thinking config, explicit output cap, backoff"]
  end

  subgraph MemoryLayer["3. Memory and permissions (multi-user only)"]
    ACL["Per-person ACL / SQL scope filter<br/>Enforced before prompt injection"]
    INGEST["Out-of-band channel extractor<br/>Captures passive bursts, decisions, owners"]
  end

  StaticPrefix --> WIRE
  HOOK --> WIRE
  ACL --> HOOK
  INGEST --> ACL
  WIRE --> EXEC
  EXEC --> FOLD
  FOLD --> WIRE
```

## Seven principles backed by committed measurements

### 1. Keep the static prompt lean, narrow the tool surface, and protect the prompt cache

Prompt caching turns every unnecessary byte in the prefix into a recurring tax across multi-turn sessions. In [teardowns.md](teardowns.md), standalone coding captures (no `world-mcp` server attached, local `o200k_base` estimates) put Pi at 1,368 tokens on a short coding prompt (2,203 on `si-01` prompt text, 4 core tools: `read`, `bash`, `edit`, `write`) vs 10,141 on Gemini CLI (10,974 on `si-01` prompt text, 13 tools). Across the five multi-user `si-01` captures with the 15-tool `world-mcp` server connected, turn-1 weight spans 12,900 on Codex (local `o200k_base`, 11 wire tools), 13,408 on QM (Anthropic `count_tokens`, 15 tools), 18,356 on OpenClaw (14 tools + 47 named built-ins), 18,416 on Claude Code (12 tools), and 20,613 on Hermes Agent (24 tools, 15,040 tool-schema tokens).

Matched Terminal-Bench 2.1 runs vary the entire harness rather than prompt size alone, so these results show an observational pattern rather than an isolated causal proof ([frontier-harness-2026-11](../benchmarks/2026-11-07-frontier-harness/report.md), [frontier-shootout-2026-11](../benchmarks/2026-11-16-frontier-shootout/README.md)):

- On **GPT-6.1 Sol**, Pi achieved $0.23 [$0.17, $0.31] per solve (220.5 s median; 51 of 52 tasks scored, with 2 pre-model-call `infra_error` exits on a leading-dash prompt before the `--` guard fix), while Codex ran 1.35x [1.14x, 1.59x] ($0.31), Hermes Agent 1.65x [1.38x, 1.95x] ($0.37), and OpenClaw 2.18x [1.79x, 2.68x] ($0.50).
- On **Opus 5.5**, Pi achieved $0.63 [$0.35, $0.99] per solve in `frontier-harness-2026-11` (51 of 52 tasks scored; 2 pre-model-call `infra_error` exits before the `--` guard fix; no clear cost difference from Claude Code at $0.64, 1.03x [0.85x, 1.34x]) and $0.55 [$0.33, $0.85] across all 52 tasks in `frontier-shootout-2026-11` (196 to 198 s median, 0 `harness_error` trials and 15 flagged safety-stop trials), while OpenClaw ran 1.43x to 1.55x ($0.85 to $0.89) and QM ran 1.40x [1.13x, 1.72x] ($0.76).
- On **Gemini 4 Carbon**, however, Pi and Gemini CLI tied on both pass rate (57.1%) and token-priced cost per solve ($1.59 vs $1.59, paired ratio 1.00x [0.83x, 1.21x]; metered cost including unreturned-stream reservation charges was $2.55 on Gemini CLI vs $1.90 on Pi) despite Gemini CLI's ~5x larger standalone turn-1 capture, showing that keeping the static prefix lean (~500 to 1,500 tokens as a design target) is a strong hypothesis rather than the sole determinant of spend.

Eliminate known cache busters from the prefix:

- **No dynamic stamps or directory listings in early blocks.** OpenClaw's per-turn timestamp prefix, 10,288-token system prompt, and unclipped 60 KB tool outputs drove 62.8% of its Opus waterfall bill into 5-minute cache writes ($0.345/trial vs $0.180 for Claude Code, [waterfall-frontier-2026-11](../benchmarks/2026-11-01-waterfall-frontier/report.md)). Gemini CLI prepends a 548-byte `<session_context>` block (542 bytes on `si-01`) with the current date and up to 200 directory entries into `contents[0]` ([gemini-cli.md](gemini-cli.md)).
- **Match cache TTL to session lifetime.** Switching QM from 5-minute cache writes to 1-hour cache writes (billed at 2x input vs 1.25x) put 63.8% of QM's Opus waterfall spend into 1-hour cache writes ([qm.md](qm.md)). Reserve 1-hour TTL for truly idle multi-hour human conversations, not tight autonomous loops.
- **Defer secondary tools without dropping server contracts.** Keep 4 to 6 core tools on the wire and load extra MCP tools on demand, while always forwarding the MCP server's operating instructions. Among field harnesses, only Claude Code forwarded gbrain's operating instructions (+1,903 tokens), whereas OpenClaw, Hermes Agent, and QM dropped them ([claude-code.md](claude-code.md)).
- **Eliminate wasted side calls.** QM sends 1 session-title side call per turn and Hermes Agent fired 24 refused model-discovery probes per trial ([hermes.md](hermes.md)); Pi sends zero side or discovery traffic when configured with `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1`, and `PI_TELEMETRY=0` ([pi.md](pi.md)).

### 2. Start with plain markdown notes and a short owner card before adding a memory database

For single-project coding across days, simple files in the workspace beat heavyweight session-import databases. In [return-to-project-2026-12](../benchmarks/2026-12-return-to-project/report.md), adding plain markdown notes (`CLAUDE.md` / `AGENTS.md` + `notes/` + a per-turn note update rule) delivered massive gains:

- **Codex (GPT-6.2 Sol):** 41.2% to 84.7% (+43.5 pts [+33.3, +53.7], n=72).
- **Claude Code (Opus 5.5):** 37.5% to 78.7% (+41.2 pts [+28.2, +53.2], n=72).

Replacing plain project notes (`CLAUDE.md` / `AGENTS.md` + `notes/` + the per-turn note instruction) with gbrain v0.60.791.0 session import under a neutral prompt did not beat plain notes in Claude Code (+0.9 pts [-7.4, +10.2], Holm p=0.822; both arms still carried Claude Code's built-in auto-memory) and fell 26.9 points behind plain notes in Codex (-38.0 to -16.7, 0 wins, 36 losses, 36 ties). No arm combined gbrain session import with instructed plain notes, so the effect of adding import on top of working notes is unmeasured.

For personal attribution, keep a concise owner identity card in the workspace. In [owner-identity-b2-2026-12](../benchmarks/2026-12-06-owner-identity-b2/report.md), only 2 of 22 claims passed: removing the short owner card shifted Opus 5.5 owner recall by -9.9 pts [-13.7, -6.0] (OI-4 accepted, Holm p=0.0010), while running a standalone gbrain importer without an agent harness shifted owner recall by -62.4 pts [-77.3, -46.6] (OI-10 rejected).

Bring in a live-indexed shared store only when the workload crosses separate conversations and restarts across a team. In [always-on-week-2026-11](../benchmarks/2026-11-22-always-on-week/report.md), gbrain live ingestion hit 94/120 (78.3%) cross-conversation recall against 47/120 (39.2%) for a plain memory folder and 0/120 for bare chat.

### 3. Persist large tool outputs to disk and pair deterministic folding with model-directed compaction

Unclipped command output destroys both context budgets and prompt-cache economics. On the 30-call growth probe, OpenClaw inlined every 60 KB tool result until requests reached 1.86 MB, whereas Claude Code saved each 58.6 KB output to a file with a 2 KB preview and grew by just 2.6 KB per call to 130.8 KB ([claude-code.md](claude-code.md), [openclaw.md](openclaw.md)).

When a long session still approaches the context ceiling, blind summary compaction is fragile. On 76 scored SWE-rebench issues capped at 64,000 input tokens ([context-folding-2026-12](../benchmarks/2026-11-30-context-folding/report.md)), OpenClaw's built-in summary compaction suffered 19 Opus and 6 Sol budget breaches plus 16 Opus and 13 Sol harness errors.

Two separate mechanisms each improved on plain summary compaction in their own arms (they were tested separately, not combined; pairing both together in one harness is a design proposal):

- **Deterministic tool-output folding (`fold` + `unfold(id)`, pooled across Opus 5.5 and GPT-6.2 Sol):** kept pass rate steady (+0.7 pts [-3.0, +4.5], 602 pairs) while cutting spend to **0.73x [0.66x, 0.80x]** and cost per solved issue to **0.72x [0.63x, 0.82x]**, reducing Sol breaches from 6 to 0 and Opus breaches from 19 to 4.
- **Model-directed compaction (`context_compact` + 85% token-budget cue, GPT-6.2 Sol only):** GPT-6.2 Sol invoked the tool on **136 of 142 (95.8%)** cued trials at **0.58x [0.48x, 0.71x]** spend and **0.48x [0.36x, 0.62x]** cost per solved issue with 0 breaches. After the post-data 16-trial top-up (Amendment 2 reran 12 Opus fold + 4 Sol context-tool lease-stopped trials), pass rate rose **+7.9 pts [+0.7, +15.8]**; read strictly as preregistered, those 16 missing trials give **no decision**, and the missing-as-fail lower bound is **+6.6 pts [-1.3, +14.5]** (the 0.58x spend cut and call-rate bars hold in every reading). As noted in the source report, the prototype required a forced budget-check failure path to rebuild active-turn state inside OpenClaw 2026.11.12.

Wire the active turn index and exact token budget into the context engine on **every** provider path. OpenClaw 2026.11.12 missed that plumbing on Opus 5.5, so 0 cued trials ever reached the model.

### 4. Enforce critical rules with hooks or startup triggers, and never silently truncate rules files

If a workflow step matters, do not rely on a passive skill file sitting on disk, and do not assume explicit slash-command invocation guarantees multi-step compliance without airtight enforcement. Five independent evaluations exposed both passive dormancy and step skipping:

- **Explicit slash-command step skipping on Opus 5.5 ([opus-gstack-follow](../benchmarks/2026-11-01-opus-gstack-follow/report.md), [investigate-gate](../benchmarks/2026-11-03-investigate-gate/report.md)):** explicitly told to run `/investigate`, `/qa`, `/review`, or `/ship` via slash-command wrappers, Opus loaded the skill body in 100% of sessions yet followed workflow steps in **0 of 46** sessions (uncounted descriptive pool across three checks, including 14 from a VOID hard-task run). A follow-up hook-enforced reproduce-first gate (`gates938-phase3`) returned `FIX-METHOD` (2 of 28 Opus sessions followed; 40 Bash-mediated source edits bypassed the edit hook), showing that hooks must also cover shell writes.
- **Day-8 project restore ([return-to-project-2026-12](../benchmarks/2026-12-return-to-project/report.md)):** a hooked startup trigger opened `/context-restore` on **68 of 72 (94.4%)** trials (71/72 checkpoint reads), compared with **0 of 24** installed-only (hooks solved activation reliably, though that save/restore arm did not improve score over plain notes: +0.9 pts [-6.9, +8.8] at 2.27x cost, $1.82 vs $0.80/trial).
- **Rule placement ([h10-rule-placement-rerun-2026-11](../benchmarks/2026-11-20-h10-rule-placement-rerun/report.md)):** per-turn hooks reached **30/30** on Codex, Hermes Agent, and OpenClaw (29/30 via system prompt or startup file on Claude Code), while unmentioned skills fell to **4/30** on Hermes Agent and **12/30 to 14/30** on Claude Code.
- **PR review activation ([review-proven-bugs-2026-12](../benchmarks/2026-12-review-proven-bugs/report.md)):** installed-only `/review` ran on only **33.5%** of Claude Code PRs unless explicitly triggered (compared with **99.4%**, 163 of 164, on Codex; QM ran plain-only for comparison and was not tested in installed mode).

If you add an automatic skill router, require an abstention threshold. In [skill-resolver-2026-11](../benchmarks/2026-11-08-skill-resolver/report.md), a per-turn suggestion block raised acceptable skill opens from 39.0% to 51.5% (+12.5 pts [+9.8, +15.3], n=1,639 pairs), but also fired on **483 of 483 (100%)** turns needing no skill.

Never silently cut user rules or skills:

- **Avoid silent length caps.** Codex truncates `AGENTS.md` past 32 KB (adherence drops from 100.0% to 49.4% at 160 KB; repaired +51.0 pts by hook or +50.2 pts by raising `project_doc_max_bytes`), OpenClaw cuts the middle past 20,000 characters (97.2% to 64.7%) and silently refuses skills over 64 KB while appearing to read them, and Hermes truncates skill descriptions at 57 characters ([rules-at-scale-2026-11](../benchmarks/2026-11-19-rules-at-scale/report.md), [openclaw.md](openclaw.md), [hermes.md](hermes.md)).
- **Load repository rules reliably and keep them concise.** QM on Opus rarely opened repository `AGENTS.md` (10.6% followed vs 91.2% on Sol), and weaker models degrade on 160 KB files even without truncation (`particle-1` on Pi fell from 100.0% to 40.7% across the matched n=18 pairs). Warn loudly when rules grow large instead of slicing silently.

### 5. Enforce per-person access control in the storage and retrieval layer

Prompt rules cannot enforce multi-user privacy once private text enters the model's context window. In [shared-brain-access-2026-11](../benchmarks/2026-11-21-shared-brain-access/report.md), an open shared brain exposed private pages on **53.5%** of bot trials, and on the Claude Code + Codex installer arms **per-person keys alone on an unlabelled brain still exposed 59.4%** of paired trials (against 60.4% open, -1.0 pts [-8.8, +6.1]). Cutting read exposure to **0 of 228** on bots required either refusing reads from unbound shared-bot connections or enforcing page-level `readable_by` reader labels paired with each person's key (which also achieved **0 of 102** on coding agents). Note that the tested `refused` control blocked reads only: 42 of 42 `remember` writes and 17 of 21 `forget` deletions still succeeded under it ([report.md](../benchmarks/2026-11-21-shared-brain-access/report.md)), so production deployments must authorize writes and deletions separately.

QM confirmed the same pattern in production-style channels ([always-on-week-qm-2026-12](../benchmarks/2026-12-05-always-on-week-qm/report.md)): enforcing room membership in SQL before building the DM recall block yielded **0 cross-member leaks across 2,781 DM recall items** (all 2,501 of 2,501 rendered prompt entries matched authorized database rows) and **0 of 28** private-DM relay leaks (16 withheld by private-DM isolation, 12 with no matching stored fact).

### 6. Extract facts from passive team channels out of band

A clean SQL filter only returns facts that actually reached the memory table. In [always-on-week-qm-2026-12](../benchmarks/2026-12-05-always-on-week-qm/report.md), QM's DM recall surfaced matching facts for **27 of 27 (100%)** eligible checks that had a matching stored fact in a permitted member channel before the ask (excluding personal-notebook facts and the 16 private-DM facts withheld by isolation), lifting overall score from 2.5% to 16.7%.

Yet QM still missed **61 of 120 checks** with no stored live fact matching the check's answer pattern, including **48 of 60** passive-channel-burst checks. The source report marks 61 as an **upper bound** on uncaptured facts because stored paraphrases omitting the required token can fail the literal match, and notes separately that across the entire replay the headless runner sent turns via `POST /v1/turns` without mirroring into `/v1/surface-cache`, leaving `channel_messages` with 0 non-empty bodies of 356 rows. An always-on team harness must wire passive channel ingestion end to end into its surface store and memory extractor, tagged with room scope, author, and timestamp, and query that store through the Principle 5 SQL filter.

### 7. Gate expensive review loops explicitly, preserve reasoning knobs across turns, and isolate untrusted outputs

Deep multi-step workflows buy real quality only when triggered at the right moment:

- **Budget review explicitly.** In [review-proven-bugs-2026-12](../benchmarks/2026-12-review-proven-bugs/report.md), explicitly running `/review` in Claude Code lifted real proven-bug catch rates from 22.0% to 35.5% (+13.5 pts [+8.6, +18.5], $5.65 vs $0.32/review) on Opus 5.5 and from 20.6% to 31.9% (+11.3 pts [+5.3, +17.9]) on `particle-1`. On Codex, told gstack reviews hit 6 provider `cyber_policy` stops vs 1 plain (the stops record only the error, not its trigger), flattening overall gains to +3.5 pts [-1.4, +8.7] alongside a higher plain baseline and extra off-target comments (dropping stopped and failed sessions raises the gap to +5.9 pts [+0.8, +11.5] on 135 bugs). Meanwhile, running heavy skill suites continuously across routine tickets drove 3.69x cost per solve on Opus ($11.91 vs $3.23) and 2.98x on Sol ($5.01 vs $1.68) in [always-on-engineer-2026-12](../benchmarks/2026-12-always-on-engineer/report.md). Run deep review on PRs and risky diffs, not every inner-loop edit.
- **Preserve reasoning and output parameters on every turn.** Live 2-turn capture showed Gemini CLI 0.68.0 drops `thinkingLevel: "HIGH"` on turn 2 after the first tool result unless configured with `modelConfigs.customOverrides`, and omits `maxOutputTokens` on the wire ([gemini-cli.md](gemini-cli.md)). Verify multi-turn wire invariants in unit tests against a fake endpoint.
- **Isolate untrusted outputs and lock down sandbox egress.** Wrap shell and web outputs in explicit untrusted delimiters (as Gemini CLI does with `<untrusted_context>`), disable uncontrolled web search/fetch inside sealed coding tasks (Hermes Agent's web tools leaked benchmark answer keys on 4 trials, including via `delegate_task`), and cap retries and payload sizes deterministically (`always-on-engineer-2026-12` lost 25 of 150 week-runs to untruncated failing-test payloads [24 argv + 1 HTTP 413] and 79 to over-reservation lease stops).

## Component blueprint: what to adopt from each tested harness

| Harness layer | Recommended design | Best measured precedent | Anti-pattern to avoid |
|---|---|---|---|
| **System prompt and tools** | ~500 to 1,500 static tokens, 4 to 6 core tools, deferred MCP with server contract preserved | **Pi** (1,368 coding / 2,203 standalone `si-01` est. tokens, 4 tools) + **Claude Code** (forwards MCP server contract) | **Muse Code** (34,093 standalone `si-01` est. tokens across 64.6 KB instructions, 35.2 KB developer message, and 31 tools), **Grok Build** (3,259 tokens on non-coding media/feedback schemas in headless mode), **Hermes Agent** (15,040 tool tokens, 24 refused probes), and **OpenClaw** (10,288 system tokens, 62.8% cache writes) |
| **Prompt caching** | Static prefix, explicit breakpoints, 5-minute TTL for active loops, session `prompt_cache_key` | **Pi** (3 static Anthropic breakpoints, session key, zero timestamps) | **OpenClaw** (per-turn timestamp prefix), **Gemini CLI** (dynamic `<session_context>` in `contents[0]`), **QM** (1-hour writes on short loops) |
| **Large tool outputs and compaction** | Persist >2 KB outputs to disk + proposed combination of deterministic `fold`/`unfold(id)` and model-callable `context_compact` at 85% cue | **Claude Code** (58.6 KB -> 2 KB preview) + **OpenClaw separate arms** (0.72x fold pooled; 0.48x `context_compact` on Sol) | **OpenClaw default** (1.86 MB unclipped history, 19 Opus 64K breaches) and unwired provider hooks (0 Opus cues) |
| **Rules and skills** | Per-turn hooks / startup triggers for must-follow workflows (covering shell writes); abstaining router; loud warning instead of silent truncation | **Codex / Hermes / OpenClaw hooks** (30/30 on `h10`), **hooked `/context-restore`** (68/72 vs 0/24) | **Passive skills** (0/24 unhooked `/context-restore`, 4/30 untold Hermes `h10`, 33.5% installed-only `/review`), **unenforced multi-step skills** (0/46 explicitly invoked Opus gstack; 40 Bash bypasses in `gates938-phase3`), **Codex 32 KB** / **OpenClaw 20K** silent cuts, **Hermes 57-char** descriptions |
| **Project and personal memory** | Plain markdown `AGENTS.md` + `notes/` + short owner card; live DB only for multi-user channels | **Plain markdown notes** (+43.5 pts Codex, +41.2 pts Claude Code) + **owner card** (+9.9 pts Opus) | **Session-import DBs on single-project coding** (-26.9 pts Codex) and standalone importers without a harness (-62.4 pts recall) |
| **Team memory and privacy** | Out-of-band passive channel ingestion + SQL-enforced per-person read/write visibility filter + page-level `readable_by` labels or unbound-bot read refusal + separate write auth | **gbrain live ingestion** (78.3% recall) + **QM SQL DM filter** (0/2,781 leaks, 27/27 permitted-channel SQL inclusion) + **unbound-bot read refusal or `readable_by` labels + per-person keys** (0/228 read exposure; writes still allowed under read refusal) | **Open shared brain** (53.5% bot exposure), **per-person keys on unlabelled pages** (59.4% on Claude Code + Codex installer arms), and **unwired passive channel ingestion** (48/60 passive-burst checks had no matching stored fact; headless replay left `channel_messages` empty) |
| **Wire safety and retries** | Preserve thinking/output params across turns, `<untrusted_context>` delimiters, exponential backoff, strict sandbox egress, bounded housekeeping concurrency | **Gemini CLI** (`<untrusted_context>`), **OpenClaw / QM-Pi** (survives 4 transient errors: 529, 529, 429, 500), **Pi** (explicit `--` option guard, added after 4 `frontier-harness-2026-11` leading-dash crashes), **Grok Build / Muse Code** (stateless byte-for-byte `reasoning.encrypted_content` replay) | **Gemini CLI turn-2 thinking drop**, **Grok Build concurrent `grok-4.6` reservation collision** ($6.82 peak turn-1 reservation), **2-to-3 retry give-ups** (Claude Code adapter / Hermes), **unfiltered web tools in sandboxes** |

## What remains unmeasured

This blueprint rests strictly on committed measurements and does not extrapolate past them:

- **Waterfall billing splits for Pi, Gemini CLI, Grok Build, and Muse Code:** none of these four harnesses ran `waterfall-frontier-2026-11`, so their exact cache-write vs cache-read dollar shares remain `not measured`.
- **Stop-gate observer payoff on Gemini 4 Neon beyond 18 tasks and on harness engines other than Pi 1.5.0:** Muse Code `1.4.28` consolidates its reminder-observer loop into a single turn-termination `goal-reminder` stop-gate that appends `<system-reminder>` developer messages to preserve prefix caching ([muse-code.md](muse-code.md)). On **Claude Opus 5.5** (`high` effort), [2026-12-opus-stop-gate-52](../benchmarks/2026-12-opus-stop-gate-52/report.md) tested this standalone cross-family stop-gate (`google:gemini-4-neon` observer, `high` effort, max 2 reminders, fail-open) across all 52 public Terminal-Bench 2.1 tasks (208 trials) and settled **keep plain Pi 1.5.0**: the stop-gate scored 81/104 (77.9%) vs 88/104 (84.6%) plain (-6.73 pp [-13.46, +0.00], sign-flip p = 0.0915, 2 wins vs 8 losses across 10 discriminating tasks) and raised cost per solved task by 25.9% ($0.68 vs $0.54, 1.26x [1.02x, 1.67x], bootstrap p = 0.0303), reversing the non-significant 18-task Opus hint in [2026-12-ideal-harness-v2](../benchmarks/2026-12-ideal-harness-v2/report.md). On **Gemini 4 Neon** (61.1% to 63.9% at 1.01x cost per solve on 18 tasks in [2026-12-ideal-harness-v2](../benchmarks/2026-12-ideal-harness-v2/report.md)), whether a stop-gate pays for itself on a larger task sample, or on harness engines other than Pi, remains unmeasured.
- **Context folding on Claude Code, Codex, and Gemini CLI, and on longer or multi-session tasks:** `context-folding-2026-12` measured folding and `context_compact` inside OpenClaw 2026.11.12 at a 64K cap. [2026-12-ideal-harness-v2](../benchmarks/2026-12-ideal-harness-v2/report.md) added compaction-only append-only folding on Pi 1.5.0 (120,000-token budget) across the same 18 tasks on Opus 5.5 and Gemini 4 Neon, but only inside its full four-layer stack: it kept prompt-cache hit rates within about 1 point of plain, yet compaction fired on only 8 of 72 enabled trials, so its own effect on pass rate and cost is not isolated. Transfer to other harness engines, and to multi-session or larger task pools that exceed the folding budget more often, is not yet measured.
- **Combined prototype validation:** no single harness currently ships all seven principles together. Testing a unified implementation end to end across coding, return-to-project, always-on multiplayer, and proven-bug review suites is the natural next experiment.

## Disclosures

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

Disclosure: OpenAI is now the key benefactor of OpenClaw, and OpenClaw's creator, Peter Steinberger, works for OpenAI. OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Hermes.

Disclosure: QM is a project of Y Combinator, which Garry Tan runs.

gstack is Garry Tan's own project.

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
