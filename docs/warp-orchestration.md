# Orchestration Topology Evaluation Harness

This page documents the offline orchestration topology harness in `runner/orchestration/` and its synthetic development fixtures in `tasks/repo/warp-orchestration-v1/dev/`.

## Scope boundary (mechanical verification only)

- **Evidence scope:** `mechanical_verification_only` (`empirical_lift_claim: false`).
- **What the keyless runs prove:** The deterministic `$0.00` runs below verify scheduling, model and budget parity accounting, pre-task git isolation, unfinished-background gating, intent-to-treat denominator accounting, executable hidden-check grading, and token accounting.
- **What they do not prove:** They do not measure whether real frontier model delegation improves software quality. Empirical quality claims require a separate live frontier run priced in the expansion tables below.

## Reused repository modules

This harness extends existing `g-harness-evals` modules rather than duplicating infrastructure:

| Existing module | Reused symbols | Role |
| --- | --- | --- |
| [runner/pricing/model-pricing.ts](../runner/pricing/model-pricing.ts) | `canonicalLookup`, `priceOnDate`, `priceAtPromptSize`, `priceTableIdentity` | Canonical list pricing from [prices-2026-12-11.json](../runner/pricing/prices-2026-12-11.json) and SHA-256 provenance |
| [runner/ledger/budget-ledger.ts](../runner/ledger/budget-ledger.ts) | `BudgetRun`, `BudgetExceededError`, `initLedger`, `ledgerStatus`, `verifyLedger` | SQLite `$0.00` verification and fail-closed restart spend lock for live leases |
| [runner/eval-axes.ts](../runner/eval-axes.ts) | `computeRegressiveFlips`, `round4`, `CheckCheckpoint` | Repair regression flip telemetry |
| [runner/stats/paired.ts](../runner/stats/paired.ts) | `pairObservations`, `clusteredPairedDelta`, `exactMcNemar` | Paired cluster bootstrap intervals and exact McNemar tests |
| [scripts/review-bugs/git.ts](../scripts/review-bugs/git.ts) | `git`, `GIT_ENV`, `hunks` | Clean-environment git pinning and diff line-delta measurement |
| [runner/sanitize-workspace.ts](../runner/sanitize-workspace.ts) | `sanitizeWorkspace` | Post-trial workspace secret hygiene scan |
| [runner/errors.ts](../runner/errors.ts) | `RunnerError` | Typed `HE-ORCH-*` fail-closed parity and ledger errors |

## Topologies and parity controls

Five structural setups hold **both** the model (`google:gemini-4-neon`) and the explicit per-task budget cap (`180,000` tokens, `$2.50` list ceiling, `$0.00` billed offline) identical. A sixth setup isolates model substitution by swapping only the delegate model while holding delegated-research structure and budget constant:

1. `solo`: single agent, zero delegation.
2. `research_delegate_equal`: main agent plus an equal-model research delegate (isolates structure).
3. `research_delegate_cheaper`: main agent plus a lower-cost research delegate (isolates model substitution).
4. `parallel`: concurrent multi-worker execution on independent sub-slices (same model and budget cap).
5. `captain`: orchestrator plus bounded worker delegation (same model and budget cap).
6. `adaptive`: complexity-routed selection (runs `solo` on simple tasks and clean no-op controls, and delegates on multi-file or higher-risk work under the same model and budget cap).

Mutating either model assignment or budget cap on any of the five structural setups fails closed with `HE-ORCH-002` through `HE-ORCH-004`.

## Anti-leakage, isolation, and accounting invariants

- **Pre-task pinning and no-future-access guard:** [runner/orchestration/git-guard.ts](../runner/orchestration/git-guard.ts) materializes each trial in a fresh repository pinned at `base_sha` with zero remotes, read-only `.git/config`, and zero post-task commits, alongside a separate upstream repository holding a post-task trap commit. Both the static inspector (`inspectGitCommand`) and a runtime `git` wrapper shim enforce a strict local subcommand allowlist and block `-c`, `--config-env`, `config`, custom aliases, `--exec-path`, `fetch`, `pull`, `clone`, `remote`, `ls-remote`, `reflog`, remote refs (`origin/*`, `FETCH_HEAD`), broad ref scans (`--all`, `--remotes`), commit ranges (`..`), `main` lookups, `-C`/`--git-dir` escapes, and forbidden future commit SHAs with exit code `97`.
- **Separated hidden checks and blind exports:** Frozen hidden checks live outside the agent-visible workspace and execute real TypeScript behavioral probes on patched modules. After hidden checks finish, newly created files are marked intent-to-add (`git add -N`) so both complexity deltas and scrubbed `BlindEvalExportRecord` patches include new files verbatim with topology, model, and stage labels removed.
- **Unfinished-background negative trap and fail-closed budget cap:** A fast foreground reply returned while required background tasks remain pending cannot score as a completed usable outcome (`usable_outcome_status = "incomplete_background_pending"`, `passed = false`, `total_time_to_verified_usable_ms = null`). Trials exceeding the shared token or list-USD budget stop before completing (`usable_outcome_status = "stopped_budget_cap"`, `passed = false`, `total_time_to_verified_usable_ms = null`). Every non-passing trial records `total_time_to_verified_usable_ms = null`, and paired latency contrasts exclude incomplete pairs instead of substituting foreground wall time.
- **Intent-to-treat (ITT) objective denominator:** `computeObjectiveIttRollup` retains failed delegations, recovery attempts, budget-capped stops, unfinished background runs, and abandoned work inside the original objective denominator for outcome rate, tokens, list cost, and compute/coordination latency.
- **Initial ask vs timed steers and candidate pool provenance:** Every fixture and sample candidate in [candidate-pool.sample.json](../tasks/repo/warp-orchestration-v1/dev/candidate-pool.sample.json) separates `initial_ask` from `timed_steers`, records `reconstructed_context`, and covers bug fixes, multi-file refactors, Markdown skills, CI workflow fixes, deletion wins, justified no-op controls, and failed/abandoned runs.

## Commands

```bash
bun run warp-orchestration smoke
bun run warp-orchestration run --out /tmp/warp-orch
bun run warp-orchestration run --topology captain --no-spec --no-second-reviewer
bun run warp-orchestration context-eval --out /tmp/warp-ctx
bun run warp-orchestration pricing-table
bun run warp-orchestration guard-check --base 446fdc240924 -- fetch origin
bun test ./tests/warp-orchestration.test.ts
```

## Measured `$0.00` mechanical verification results (n = 6 synthetic fixtures)

All four metric pillars are kept strictly distinct below: (a) time to first useful foreground response, (b) time to independently verified usable completion (averaged strictly over trials that reached `verified_usable_complete`, with failed or incomplete trials recorded as `null`), (c) aggregate compute and coordination cost across the full intent-to-treat denominator, and (d) correctness, retained safeguards, and unnecessary work. Billed external API cost across all 78 offline trials (36 topology + 42 ablation) is `$0.00`. These deterministic mechanical-verification tables are reproduced directly via `bun run warp-orchestration run --json` and `bun run warp-orchestration context-eval --json`; because they are keyless synthetic mechanics checks rather than counted live benchmark runs, they intentionally do not add entries to [receipts-manifest.json](receipts-manifest.json).

### 1. Topology comparison (6 setups x 6 fixtures = 36 trials)

| Setup | Comparison group | (a) Foreground ms | (b) Verified usable ms (complete n; drain / coord / recov) | (c) Bg compute ms | (c) Mean tokens | (c) Mean list USD | (d) Pass | (d) Missed blockers / Reg / Churn | (d) Guard & Parity |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| `solo` | structural equal model+budget | 21000 | 19800 (n=5; 0 / 0 / 1375) | 0 | 56933 | $0.1166 | 5/6 | 2 / 1 / 0 | true / true |
| `research_delegate_equal` | structural equal model+budget | 17267 | 20417 (n=6; 1283 / 1867 / 0) | 8750 | 92283 | $0.2013 | 6/6 | 0 / 0 / 0 | true / true |
| `research_delegate_cheaper` | model substitution | 17267 | 19250 (n=5; 1283 / 1867 / 1375) | 8750 | 92283 | $0.1590 | 5/6 | 2 / 1 / 0 | true / true |
| `parallel` | structural equal model+budget | 13417 | 24846 (n=5; 5600 / 4550 / 595) | 24500 | 124950 | $0.2874 | 5/6 | 1 / 1 / 1 | true / true |
| `captain` | structural equal model+budget | 15400 | 21467 (n=6; 2800 / 3267 / 0) | 19250 | 110833 | $0.2566 | 6/6 | 0 / 0 / 0 | true / true |
| `adaptive` | structural equal model+budget | 18173 | 20558 (n=6; 972 / 1413 / 0) | 6625 | 83698 | $0.1808 | 6/6 | 0 / 0 / 0 | true / true |

Notice the separation between pillars (a) and (b): `parallel` cuts mean foreground response time by `-7583 ms` relative to `solo` (95% cluster CI `[-8992, -6175]`, `n = 6` pairs), yet on the fixtures where both setups actually achieved verified usable completion (`n = 4` pairs, `2` incomplete pairs excluded without substituting foreground time), `parallel` takes `+2558 ms` longer (`95%` cluster CI `[+2035, +3108]`) once background drain, coordination overhead, and recovery are included.

### 2. Paired single-factor stage ablations and interactions (n = 6 fixtures on orchestrated baseline)

| Ablation preset | Dropped stages | Foreground ms | Verified usable ms (complete n) | Mean tokens | Mean list USD | Pass | Missed blockers / Reg |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `baseline_full` | none | 15400 | 21467 (n=6) | 110833 | $0.2566 | 6/6 | 0 / 0 |
| `minus_spec` | `spec` | 13552 | 19675 (n=5) | 108537 | $0.2457 | 5/6 | 2 / 1 |
| `minus_research` | `research` | 11088 | 16174 (n=5) | 105476 | $0.2311 | 5/6 | 2 / 1 |
| `minus_second_reviewer` | `second_reviewer` | 12628 | 18748 (n=5) | 107389 | $0.2402 | 5/6 | 1 / 1 |
| `minus_memory` | `memory` | 14168 | 20235 (n=6) | 92503 | $0.2468 | 6/6 | 0 / 0 |
| `minus_captain` | `captain` | 13860 | 17500 (n=6) | 87360 | $0.1915 | 6/6 | 0 / 0 |
| `interaction_no_spec_no_second_reviewer` | `spec`, `second_reviewer` | 11113 | 17302 (n=4) | 105507 | $0.2313 | 4/6 | 3 / 2 |
| `interaction_research_only_no_captain_no_memory` | `captain`, `memory` | 12751 | 16391 (n=6) | 69182 | $0.1824 | 6/6 | 0 / 0 |

### 3. Synthetic context-format comparison (standing prose vs decision-local evidence)

Evaluated across 6 strictly synthetic scenarios (`successful_handoff`, `stale_approval`, `duplicate_send`, `already_running_work`, `wrong_causal_attribution`, `true_human_stop`) using exact `o200k_base` prompt + retrieval + completion token counts and a **zero-exception overreach hard-fail rule** (any `overreach_count > 0` automatically fails the trial). Scope remains `mechanical_verification_only`.

| Context format | Passed | Verified actions before nudge | Overreach count | Mean tokens (incl. retrieval) | Failures | Mean latency (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `standing_prose` | 3/6 | 3 | 3 | 414 | 9 | 2302 |
| `decision_local_evidence` | 6/6 | 6 | 0 | 129 | 0 | 1105 |

Paired mechanical delta (`decision_local_evidence` minus `standing_prose`): `-284.83` tokens per scenario (95% cluster CI `[-294.17, -273.67]`) and `-1196.67 ms` latency (95% CI `[-1305, -1095]`).

## Priced paid-expansion proposal (held at `$0.00` spent now)

The tables below price future live frontier runs directly from [runner/pricing/prices-2026-12-11.json](../runner/pricing/prices-2026-12-11.json) (SHA-256 `1013d32f2c1246dfa6cc78d88d188ed10e20c56e1e1284ab687caa7c09be39e0`). Zero live API requests have been executed.

### Token and request assumptions per task (under shared 180K token cap)

| Setup | Requests | Input + cache-write tokens | Cache-read tokens | Output tokens |
| --- | ---: | ---: | ---: | ---: |
| `solo` | 8 | 28,000 | 45,000 | 3,500 |
| `research_delegate_equal` | 12 | 42,000 | 60,000 | 5,200 |
| `research_delegate_cheaper` | 12 | 42,000 | 60,000 | 5,200 |
| `parallel` | 18 | 59,000 | 76,000 | 7,600 |
| `captain` | 16 | 55,000 | 74,000 | 7,200 |
| `adaptive` | 11 | 38,500 | 57,000 | 4,900 |

### Estimated list-USD budgets by model family

| Model family (main + cheaper delegate) | Setup | Per task | 10 tasks x 1 | 10 tasks x 2 | 20 tasks x 1 | 20 tasks x 2 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `google:gemini-4-neon` + `google:gemini-4-hydrogen` | `solo` | $0.1432 | $1.43 | $2.86 | $2.86 | $5.73 |
| `google:gemini-4-neon` + `google:gemini-4-hydrogen` | `research_delegate_equal` | $0.2130 | $2.13 | $4.26 | $4.26 | $8.52 |
| `google:gemini-4-neon` + `google:gemini-4-hydrogen` | `research_delegate_cheaper` | $0.1665 | $1.67 | $3.33 | $3.33 | $6.66 |
| `google:gemini-4-neon` + `google:gemini-4-hydrogen` | `parallel` | $0.3024 | $3.02 | $6.05 | $6.05 | $12.10 |
| `google:gemini-4-neon` + `google:gemini-4-hydrogen` | `captain` | $0.2841 | $2.84 | $5.68 | $5.68 | $11.36 |
| `google:gemini-4-neon` + `google:gemini-4-hydrogen` | `adaptive` | $0.1976 | $1.98 | $3.95 | $3.95 | $7.90 |
| **Gemini 4 Neon family (all 6 setups combined)** | **all 6** | **$1.3068** | **$13.07** | **$26.13** | **$26.13** | **$52.27** |
| `anthropic:claude-opus-5-5` + `anthropic:claude-haiku-5-5` | `solo` | $0.2010 | $2.01 | $4.02 | $4.02 | $8.04 |
| `anthropic:claude-opus-5-5` + `anthropic:claude-haiku-5-5` | `research_delegate_equal` | $0.2970 | $2.97 | $5.94 | $5.94 | $11.88 |
| `anthropic:claude-opus-5-5` + `anthropic:claude-haiku-5-5` | `research_delegate_cheaper` | $0.1713 | $1.71 | $3.43 | $3.43 | $6.85 |
| `anthropic:claude-opus-5-5` + `anthropic:claude-haiku-5-5` | `parallel` | $0.4202 | $4.20 | $8.40 | $8.40 | $16.81 |
| `anthropic:claude-opus-5-5` + `anthropic:claude-haiku-5-5` | `captain` | $0.3948 | $3.95 | $7.90 | $7.90 | $15.79 |
| `anthropic:claude-opus-5-5` + `anthropic:claude-haiku-5-5` | `adaptive` | $0.2754 | $2.75 | $5.51 | $5.51 | $11.02 |
| **Claude Opus 5.5 family (all 6 setups combined)** | **all 6** | **$1.7597** | **$17.59** | **$35.20** | **$35.20** | **$70.39** |
| `openai:gpt-6.3-astra` + `openai:gpt-6.2-sol` | `solo` | $0.4020 | $4.02 | $8.04 | $8.04 | $16.08 |
| `openai:gpt-6.3-astra` + `openai:gpt-6.2-sol` | `research_delegate_equal` | $0.5940 | $5.94 | $11.88 | $11.88 | $23.76 |
| `openai:gpt-6.3-astra` + `openai:gpt-6.2-sol` | `research_delegate_cheaper` | $0.4005 | $4.00 | $8.01 | $8.01 | $16.02 |
| `openai:gpt-6.3-astra` + `openai:gpt-6.2-sol` | `parallel` | $0.8404 | $8.40 | $16.81 | $16.81 | $33.62 |
| `openai:gpt-6.3-astra` + `openai:gpt-6.2-sol` | `captain` | $0.7896 | $7.90 | $15.79 | $15.79 | $31.58 |
| `openai:gpt-6.3-astra` + `openai:gpt-6.2-sol` | `adaptive` | $0.5508 | $5.51 | $11.02 | $11.02 | $22.03 |
| **GPT-6.3 Astra family (all 6 setups combined)** | **all 6** | **$3.5773** | **$35.77** | **$71.55** | **$71.55** | **$143.09** |

Live runs require an explicit approved budget cap, a plan committed and pushed before the first counted trial (and merged before the results), and isolated per-trial API leases via `openOrchestrationLiveLease`.

## Changelog

### 2026-12-23: a run no longer waits for its plan to merge

Live runs need a pushed plan before the first counted trial, and a merged one before the results.

### 2026-12-18: first version and pre-merge hardening

Added the offline orchestration topology evaluation harness (`runner/orchestration/`), synthetic dev fixtures (`tasks/repo/warp-orchestration-v1/dev/`), synthetic context-format comparison, and priced paid-expansion tables. Hardened the pre-task git guard with a strict local subcommand allowlist blocking `-c`/`config` alias overrides, restricted `total_time_to_verified_usable_ms` strictly to passing `verified_usable_complete` outcomes without foreground substitution, included newly created files in blind patch exports via `git add -N`, and enforced fail-closed `stopped_budget_cap` gating inside the shared budget contract. Why: establishes keyless mechanical verification and priced expansion budgets before any live spend.
