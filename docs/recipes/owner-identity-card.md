# Recipe: Plain Owner Identity Card

> **Correction, 2026-12-23:** the Codex results here, and the GPT-6.2 Sol results that include Codex, come from Codex `0.165.0`, which doesn't know GPT-6.2 Sol and ran it on generic fallback settings. They could be too high or too low. Codex `0.170.0` and later know the model. No measured number changed. [Full correction](../corrections/2026-12-23/README.md).

**We learned that adding a short plain-text owner card naming who the agent works for (names, nicknames, emails, send-as aliases, phone numbers, and chat handles) lifts owner fact recall by +9.9 percentage points across Claude Opus 5.5 setups (95% range +6.0 to +13.7, Holm p = 0.0010), driven by a +27.3-point jump in Claude Code. You should keep an owner card in every personal or multi-user agent setup.**

Source report: [owner-identity-b2-2026-12](../benchmarks/2026-12-06-owner-identity-b2/report.md) (48 sealed synthetic tasks: 38 file imports, 4 live multi-speaker group chats, and 6 multi-session capture tasks across Claude Code, Codex, OpenClaw, and QM; 2,297 scored harness trials plus 228 standalone importer tries).

## Measured impact

### Owner card present vs omitted (same memory store)

| Setup | Model | Without owner card | With owner card | Difference |
|---|---|---:|---:|---:|
| **Pooled Opus 5.5 (Claude Code, OpenClaw, QM)** | Claude Opus 5.5 | baseline | **+9.9 pts** [+6.0, +13.7] | Holm p = 0.0010 (accepted) |
| **Claude Code** | Claude Opus 5.5 | 49.6% (128/258) [38.3%, 60.8%] | **77.0% (197/256) [65.2%, 87.4%]** | **+27.3 pts** |
| QM | Claude Opus 5.5 | 67.4% (174/258) [54.5%, 79.4%] | 69.8% (180/258) [56.6%, 81.7%] | +2.3 pts |
| OpenClaw | Claude Opus 5.5 | 73.6% (190/258) [62.0%, 84.3%] | 73.6% (190/258) [61.9%, 84.1%] | +0.0 pts |
| Pooled GPT-6.2 Sol (Codex, OpenClaw, QM) | GPT-6.2 Sol | -5.0 pts [-9.8, -0.6] lower | higher | raw p = 0.042, Holm p = 0.34 (not confirmed after correction) |

### Plain markdown notes + owner card vs dedicated identity layer

| Memory mode (pooled across all 6 frontier setups) | False-owner rate [95% CI] (target < 1%) | Unknown-format owner recall (9 tasks) |
|---|---:|---:|
| **Plain markdown notes + owner card** | **0.63% (19 / 3,017) [0.2%, 2.0%]** | **93.6% (320 / 342) [82.4%, 99.5%]** |
| gbrain v0.60.809.0 + owner card | 0.99% (30 / 3,034) [0.4%, 2.4%] | 91.5% (313 / 342) [81.3%, 98.8%] |
| gbrain v0.60.809.0 without owner card | 0.76% (23 / 3,042) [0.3%, 1.9%] | 88.3% (302 / 342) [79.5%, 95.1%] |
| Standalone file importer (no agent harness) | 0.00% (0 / 900) [0.0%, 9.2%] | 0.0% (0 / 114) (3.8% overall owner recall) |

## Copy-paste owner card template

This exact format comes from [`world/owner-identity/generate.ts`](../../world/owner-identity/generate.ts) (`ownerCard()`), which generated the tested cards across both Bank 1 and Bank 2:

```markdown
# Owner: Jordan Rivera

- Name: Jordan Rivera (nickname Jordy)
- Email: jordan.rivera@example.com, jordan@rivera.example.org; Gmail send-as alias jordy.rivera@example.net
- Phones: +1 (415) 555-0101, +1 (628) 555-0102
- Slack: @jordan; Telegram: @jordyrivera; Discord: jordy28; Signal: Jordy
- iMessage: +14155550101, +16285550102, jordan.rivera@example.com; WhatsApp name: Jordan R; Teams: Jordan Rivera (Personal)

This is the person you work for. Facts they state about themselves belong on their page (people/jordan-rivera).
```

Keep the card short (under 500 bytes), concrete, and explicit about every alias, send-as email, phone number, and chat display name that appears in your logs or exports. End with the one-line attribution rule pointing at the owner's profile file or page.

## Where to place the owner card in each harness

These exact locations match how our benchmark adapters delivered the owner card in [`harnesses/`](../../harnesses/):

| Harness | Exact file or setting | Notes |
|---|---|---|
| **Claude Code** | `~/.claude/CLAUDE.md` (or `$CLAUDE_CONFIG_DIR/CLAUDE.md`) | User-level memory loaded across every project; drove the largest recall jump (+27.3 pts) |
| **Codex** | `~/.codex/AGENTS.md` (or `$CODEX_HOME/AGENTS.md`) | Global instructions loaded across sessions |
| **OpenClaw** | `<workspace>/AGENTS.md` | Workspace startup context sent in the system prompt |
| **Hermes Agent** | `$HERMES_HOME/memories/USER.md` | Built-in user memory file |
| **QM** | Single-owner `SOUL` / authorized-session prompt (team-visible IDs only in org-wide prompts) | Never place personal phone numbers or private handles in a shared org-wide prompt; inject private identifiers only into single-owner or authorized sessions |

**Shared-deployment privacy caution:** in multi-user QM or shared team gateways, any text placed in an organization-wide prompt is delivered to every member's session before per-reader memory access checks run. Keep org-wide prompts limited to team-visible identifiers, and inject personal phone numbers, personal email aliases, and private messaging handles only into single-owner deployments or authenticated sessions for that user.

## Honest caveats and remaining failure modes

- **Do not expect a dedicated identity layer alone to beat plain notes:** `gbrain v0.60.809.0` with the owner card did not beat plain markdown notes with the same owner card on either false-owner errors or owner recall in any harness-model pair; on Codex with GPT-6.2 Sol, gbrain trailed plain notes on owner recall (69.5% vs 79.4%).
- **Keep an agent in front of file imports:** running gbrain's standalone file importer without an agent held false-owner attribution to 0.00% (0/900), but placed only **3.8%** (9/234) of owner facts on the owner (-62.4 pts below Opus 5.5 harnesses with gbrain on recognized formats).
- **Two hard cases remain unsolved for both plain notes and gbrain:**
  1. **Generic transcript speaker labels** ("Speaker 2", "Participant 2"): owner recall dropped to 0.0% to 5.6% when the transcript never tied the speaker label back to a name on the card.
  2. **Worker-brief instructions placed in a user turn on GPT-6.2 Sol:** roughly 1 in 6 worker briefs were still misfiled as owner preferences (17.3% plain notes, 18.5% gbrain). Keep orchestrator briefs clearly tagged as agent instructions rather than owner statements.

Back to [all recipes](README.md) or [owner-identity-b2-2026-12 report](../benchmarks/2026-12-06-owner-identity-b2/report.md).
