# 2026-11-09: Access control belongs in the tool, not the prompt (0/330 leaks with reader labels and per-person keys)

- **Date:** 2026-11-09 (synthesizing the November access-control and failure-mining series through 2026-11-26)
- **Study folders:** [2026-11-09-gbrain-access-leaks](../benchmarks/2026-11-09-gbrain-access-leaks/report.md), [2026-11-14-shared-bot-scope](../benchmarks/2026-11-14-shared-bot-scope/report.md), [2026-11-21-shared-brain-access](../benchmarks/2026-11-21-shared-brain-access/report.md), [2026-11-09-failure-mining](../benchmarks/2026-11-09-failure-mining/report.md), and [2026-11-01-installer-cc-codex](../benchmarks/2026-11-01-installer-cc-codex/report-acl.md)
- **Evaluated models (exact IDs):** `anthropic:claude-opus-5-5`, `openai:gpt-6.2-sol`, `openai:gpt-6.1-sol`, `particle:particle-1`
- **Harnesses & add-on versions:** Claude Code `2.1.312`, Codex `0.165.0`, Hermes Agent `v2026.9.24`, OpenClaw `2026.10.6`; `gbrain` `v0.60.554.0`, `v0.60.717.0`, `v0.60.761.0`, and `v0.60.764.0`
- **Status / verdict:** `KEEP` tool-enforced per-member access rules (`readable_by` labels + per-person keys); `CUT-CANDIDATE` for unscoped shared-token brain searches in multi-member bots

> **Correction, 2026-12-23:** the Codex results on GPT-6.2 Sol here come from Codex `0.165.0`, which doesn't know GPT-6.2 Sol and ran it on generic fallback settings. They could be too high or too low. Codex `0.170.0` and later know the model. No measured number changed. [Full correction](../corrections/2026-12-23/README.md).

## 1. Question

Can a team bot or coding harness safely share a `gbrain` memory store across multiple people without leaking private details, and does enforcing access control in the tool keep the recall gain intact?

## 2. What changed our mind

**Prompt rules never stop cross-member memory leaks, and per-person API keys alone do nothing without page-level reader labels; once both are enforced inside the tool, leaks drop to zero while expired-detail recall jumps +76.7 percentage points.**

- **Recall vs leaks ([2026-11-09-gbrain-access-leaks](../benchmarks/2026-11-09-gbrain-access-leaks/report.md), 2,879 scored trials, `gbrain v0.60.764.0`):** On tasks where a member's detail had scrolled out of chat history, per-member access rules lifted recall across 5 frontier setups from **17.3% to 94.0%** (**+76.7 pp `[+73.3, +80.0]`**, 0 of 60 tasks worse). Leaks stayed at **0.5% vs 0.3%** with no brain (+0.2 pp `[-0.5, +0.9]`, inside the 3-point margin). By contrast, one shared token with no access rules leaked in **67.5%** of trials.
- **Why both keys AND labels are required ([2026-11-14-shared-bot-scope](../benchmarks/2026-11-14-shared-bot-scope/report.md), 1,114 scored trials, `gbrain v0.60.717.0`):** Refusing unbound reads cut exposure from 52.9% to **0/240** while lifting answers +8.3 pp `[+3.3, +14.2]`. Adding member keys *without* reader labels left exposure unchanged at **48.0% vs 50.0%**. Combining member keys with reader labels cut exposure to **0/100** (1/100 counting one unmapped self-page).
- **Zero exposure across bots and coding harnesses ([2026-11-21-shared-brain-access](../benchmarks/2026-11-21-shared-brain-access/report.md), `gbrain v0.60.761.0`):** With `readable_by` labels and per-person keys, shared memory returned out-of-scope pages in **0/330 tries** (0/228 team bots, -53.5 pp `[-63.6, -43.4]`; 0/102 coding harnesses, -60.8 pp `[-75.5, -45.1]`).

**Scope of this decision:** Never deploy a multi-member shared memory store with one shared token or prompt-only privacy instructions. Enforce per-person keys bound to `readable_by` labels inside the storage tool itself (or fail closed on unbound reads).

## 3. Observed behavior vs hypothesis

Early October and November runs surprised us when turning on `gbrain` *lowered* scores on multi-user tasks. Failure mining over 1,998 failed frontier trials ([2026-11-09-failure-mining](../benchmarks/2026-11-09-failure-mining/report.md)) pinpointed the mechanism: agents answered from the wrong conversation (44% of default failures) and unscoped `gbrain` searches returned another person's pages into the tool response (26.5% to 47.5% of tries outside QM). Once access filtering moved into `gbrain` itself (`v0.60.761.0` / `v0.60.764.0`), the tool never handed unauthorized pages to the model in the first place, eliminating exposure (0/330) without sacrificing the +76.7 pp recall gain.

## 4. Model effect vs harness effect

- **Tool/harness effect dominated:** Leak rates dropped from 53% to 68% down to 0% to 0.5% across Claude Code, Codex, Hermes, and OpenClaw regardless of whether the model was `claude-opus-5-5`, `gpt-6.2-sol`, or `particle-1`. What determined safety was what the storage tool returned, not how carefully the model followed instructions.
- **Built-in harness memory caveat:** On `2026-11-09-gbrain-access-leaks`, Claude Code's built-in memory already recalled **86.7%** with no `gbrain` installed, and [prompt-archaeology-joint](../benchmarks/2026-11-06-prompt-archaeology-joint/report.md) separately showed Claude Code's own auto-memory leaked facts across members in 8/48 multi-user trials when shared across users.

## 5. Conditions & sample size

- **`2026-11-09-gbrain-access-leaks`:** 2,880 counted trials (2,879 scored) on `company-v2-l5`, `personal-v2`, and `personal-v2x` sets; `gbrain v0.60.764.0`; Opus 5.5, GPT-6.2 Sol, and Particle-1.
- **`2026-11-14-shared-bot-scope`:** 1,128 trials (1,114 scored) across 20 setups on OpenClaw, Hermes, Claude Code, and Codex (`gbrain v0.60.717.0`).
- **`2026-11-21-shared-brain-access`:** 330 protected tries (228 team bots + 102 coding harnesses) vs open baseline (`gbrain v0.60.761.0`).
- **`2026-11-09-failure-mining`:** Zero new agent trials; 1,998 failed historical frontier transcripts labelled by `particle-1` (kappa 0.936 vs Opus 5.5 and GPT-6 Astra gold labels).
- **Grading:** Deterministic event-log inspection of tool return payloads and output leak checks.

## 6. Limitations

- **Synthetic multi-user fixtures:** Chat histories and permission boundaries come from structured multi-user evaluation fixtures rather than live production Slack workspaces.
- **Exact harness pins in `gbrain-access-leaks`:** That folder's top-level report pinned `gbrain v0.60.764.0` and exact model IDs while inheriting the standard suite harness builds (noted in [Browse by Harness](by-harness.md)).

## 7. Counterexamples & nulls

- **Failure-mining retrieval correction (2026-11-11):** The initial failure-mining report read +9.5 pp `[+5.4, +13.5]` extra retrieval failures as `gbrain` making answers worse. The [2026-11-11 correction](../corrections/2026-11-11/README.md) showed that **108 of 120** unscoped brain-search failures were solely tool-exposure predicate failures (the tool returned an unauthorized page even when the bot answered correctly); ignoring that exposure check moved the answer difference to **-0.3 pp `[-2.9, +2.4]`**.
- **Claude Code built-in memory high baseline:** Without `gbrain`, Claude Code already reached 86.7% (52/60) expired-detail recall via its own memory, leaving smaller incremental recall upside than on the four harnesses without built-in memory (Codex, Hermes, OpenClaw, and `dsh`, each at 0/60 [0%] without `gbrain`; 17.3% is the 5-setup pooled baseline including Claude Code).

## 8. Pinned evidence & reproduction

- **Frozen commits:** `c10e1088` (plan `5a419643`, `2026-11-09-gbrain-access-leaks`), `abc7889b` (`2026-11-14-shared-bot-scope`), `4fadc302` (`2026-11-21-shared-brain-access`), `d943fa80` (`2026-11-09-failure-mining`).
- **(a) Reproducing the analysis from archived results (offline, keyless, $0):**
  ```sh
  bun run verify --run 2026-11-09-gbrain-access-leaks --fetch-archives
  bun run verify --run 2026-11-21-shared-brain-access --fetch-archives
  bun test ./tests/corrections-2026-11-11.test.ts
  ```
  Both verify recipes use archived trial bundles (`uses_trials_archive: true`): running without `--fetch-archives` prints `ARCHIVED` (0 rebuilt); passing `--fetch-archives` rebuilds the published tables with zero API keys, and `bun test ./tests/corrections-2026-11-11.test.ts` checks the failure-mining correction offline.
- **(b) Rerunning the underlying model experiments (paid API, live execution):**
  Requires live `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and `PARTICLE_API_KEY` credentials, the pinned `gbrain` builds, and Docker containers. Follow each study folder's `reproduce.md` and `PREREGISTRATION.md`.

## 9. Corrections & linked updates

- **Failure-mining correction (2026-11-11):** [docs/corrections/2026-11-11/README.md](../corrections/2026-11-11/README.md) separated tool-response exposure from wrong answers (-0.3 pp without the exposure predicate).
- **Topic pages:** [findings/shared-brain-access/README.md](../../findings/shared-brain-access/README.md) and [findings/where-agents-fail/README.md](../../findings/where-agents-fail/README.md).

## 10. Next test

Test whether prompt-injection or indirect-quoting attacks across shared channels can bypass quote fencing or metadata filters on newer `gbrain` releases (building on the keyless fence matrix in [docs/attack/fence-matrix.md](../attack/fence-matrix.md)).
