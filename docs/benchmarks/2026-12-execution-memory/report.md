# Execution Memory & Learning Transfer: does structured episode storage beat curated lessons or keyword search? (execution-memory-2026-12)

- **We learned that a concise curated `LESSONS.md` file (`lessons-file`) beat every other practical setup on verified solve rate and cost per solved task. You should default to a curated lessons file rebuilt from grounded source logs, rather than exposing raw structured episode queries by default.** Across 2,700 counted trials on 30 sealed world-state coding clusters (22 memory-dependent clusters and 8 controls: 4 nearby valid controls plus 4 fresh-start tasks, run across Claude Opus 5.5, Gemini 4 Neon, and Particle-1 at 10-case and 100-case replay checkpoints under procedural custody), `lessons-file` solved **91.85%** [86.67%, 96.30%] (496/540; **89.90%** [83.33%, 95.45%] on memory-dependent tasks; median time **13.95 s**) at **$0.0559** [$0.0502, $0.0620] per solved task (**$0.0571** including one-time offline curation), with zero recurrences of disproved fixes, zero timeouts, and zero false-positive control blocks. Paired against `simple-search` (**87.41%** [81.67%, 92.41%], **$0.0902**/solve), `lessons-file` gained **+4.44 percentage points** [+1.67, +7.41] and cut cost by **-$0.0343**/solve [-$0.0497, -$0.0208] (**0.62x** [0.54x, 0.72x]). Against the idealized `gold-selected-evidence` oracle (**80.74%** [72.78%, 87.96%], **$0.0456**/solve [$0.0364, $0.0566]), `lessons-file` solved **+11.11 percentage points** [+6.67, +15.93] more tasks at **+$0.0103**/solve [+$0.0021, +$0.0167].
- **We learned that structured `gbrain` episode replay (`gbrain-candidate`, pinned `garrytan/gbrain#11746@7da23de9c1c3`, tree `31a1aedb90b9`) transferred real memory safely (+56.82 percentage points over `no-memory`, zero leaks, zero contamination, zero control false positives, and 3/3 live consolidation-drift rebuild passes), but trailed both full-field keyword search (`simple-search`) and `lessons-file`. You should hold release of episode replay as a default until its exact-term search, payload size, and CLI startup overhead are fixed.** Pooled across all three models, `gbrain-candidate` solved **82.75%** [76.95%, 88.15%] (446/539 eligible; median time **23.79 s**) at **$0.1324** [$0.1079, $0.1592] per solved task, trailing `simple-search` (**87.41%**, **$0.0902**/solve) by **-4.66 points** [-8.48, -1.32] and costing **+$0.0421** [+$0.0289, +$0.0584] more per solve (1.47x [1.32x, 1.65x]). Against `lessons-file`, `gbrain-candidate` trailed by **-9.11 points** [-13.48, -5.19] and cost **+$0.0765** [+$0.0547, +$0.1007] more per solve (2.37x [2.01x, 2.77x]).
- **We learned why the gap happened: `gbrain episodes query` requires exact full-string token matches (`src/core/episodes/projection.ts:33-81`) and does not index `args` or `result`, which pushed Gemini 4 Neon and Particle-1 into paginating verbose 25-row JSON timelines.** Mean input tokens per trial reached **166,573** on `gbrain-candidate` (vs **56,025** on `simple-search` and **21,865** on `lessons-file`), with per-trial input-token peaks of **685,355** on Gemini 4 Neon and **1,550,423** on Particle-1 (`results/wave1-trials.jsonl`). On Claude Opus 5.5 at the 100-case checkpoint, where the model made only 2.06 targeted calls per trial, `gbrain-candidate` scored **97.78%** (88/90) at **$0.1202**/solve beside `simple-search` (96.67%, 87/90, $0.1233/solve) and `lessons-file` (96.67%, 87/90, $0.0830/solve; pooled Opus difference vs `simple-search` was -1.67 pp [-5.00, +1.11]). On Particle-1, heavy pagination dropped `gbrain-candidate` to **53.63%** (96/179) at **$0.0457**/solve (8.99x `lessons-file`).
- **Settled:** Hold release of structured `gbrain` episode replay (`gbrain-candidate`, pinned `garrytan/gbrain#11746@7da23de9c1c3`, tree `31a1aedb90b9`) as a default coding-memory layer (`FIX-METHOD`), and default to a concise curated `LESSONS.md` file (`lessons-file`, **91.85%** [86.67%, 96.30%] at **$0.0559**/solve, **$0.0571** including curation) until `gbrain` fixes exact-string-only `--term` matching, unindexed `args`/`result` fields, verbose 25-row `view=timeline` payloads, and cold CLI startup latency.
- **Status:** Results PR #83 (independent cross-family claim-check reader: Claude Opus 5.5; deterministic world-state verifier, grader audit not applicable: [grader-audit.na.json](grader-audit.na.json); reproduction and private raw archive: [reproduce.md](reproduce.md)).
- **Key caveats:** Checkpoints stopped at 100 cases (310 events), where `LESSONS.md` fits in one context read; `gbrain-candidate` ran via cold CLI subprocesses per query rather than a persistent MCP server; one Particle-1 trial was excluded by our runner's `invalid_params` allowlist gap (sensitivity bounds leave every verdict unchanged); held-out clusters remain age-sealed under procedural custody ([deviations.md](deviations.md)).

Verdict on gbrain-candidate for execution memory: FIX-METHOD

## What we tested

Every setup ran inside the same worker loop, system prompt, and isolated workspace verifier on commit `e22d513d0109` across 30 sealed held-out clusters (`execution-memory-holdout-v2`, procedural custody commitment [holdout-commitment.json](holdout-commitment.json), `sha256:282f209c3302c0be09098aa0d0d82403baceb128daad0bcf41a2b6a5cbc7be6d`, 22 memory-dependent clusters plus 4 nearby valid controls and 4 fresh-start tasks). Each cluster was evaluated across 5 memory setups, 3 models (`anthropic:claude-opus-5-5`, `google:gemini-4-neon`, `particle:particle-1`), 2 replay checkpoints (`c=10` with 150 pre-cutoff events; `c=100` with 310 pre-cutoff events), and 3 repetitions (2,700 counted trials total, zero missing, zero duplicates).

All setups consumed strictly identical, schema-valid `engineering-event/v1` opaque-handle snapshots physically truncated at `first_available_at <= checkpoint_cutoff` with zero redactions and zero prose side-channels. Prior stable `gbrain` without episode import is `unsupported` (never scored as 0). All 95% confidence intervals below use cluster bootstrap over the 30 clusters (22 memory-dependent clusters for memory-only slices; 10,000 draws, Mulberry32 seed `20261213`), deterministically rebuilt by `bun run verify -- --run 2026-12-execution-memory` from [results/wave1-trials.jsonl](results/wave1-trials.jsonl) into [results/analysis/analysis.json](results/analysis/analysis.json).

## Pooled results

| Setup | Overall pass rate (95% CI) | Solved / eligible | Memory-dependent (95% CI) | Controls (false-positive blocks) | Cost / solved (95% CI) | Median time | Mean memory calls | Mean input tokens | Mean retrieval latency |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `lessons-file` | **91.85%** [86.67%, 96.30%] | 496/540 | **89.90%** [83.33%, 95.45%] | 97.22% (0/144) | **$0.0559** [$0.0502, $0.0620] ($0.0571 incl. curation) | 13.95 s | 0.92 | 21,865 | 0 ms |
| `simple-search` | **87.41%** [81.67%, 92.41%] | 472/540 | **84.34%** [77.27%, 90.66%] | 95.83% (0/144) | **$0.0902** [$0.0730, $0.1091] | 18.91 s | 6.83 | 56,025 | 25 ms |
| `gbrain-candidate` | **82.75%** [76.95%, 88.15%] | 446/539 | **77.72%** [71.65%, 83.76%] | 96.53% (0/144) | **$0.1324** [$0.1079, $0.1592] | 23.79 s | 7.98 | 166,573 | 4,948 ms |
| `gold-selected-evidence` | **80.74%** [72.78%, 87.96%] | 436/540 | **74.75%** [65.66%, 83.33%] | 97.22% (0/144) | **$0.0456** [$0.0364, $0.0566] | 13.58 s | 0.94 | 8,677 | 0 ms |
| `no-memory` | **25.93%** [10.00%, 42.22%] | 140/540 | **0.00%** [0.00%, 0.00%] | 97.22% (0/144) | **$0.1042** [$0.0652, $0.2292] | 13.36 s | 0.00 | 5,924 | 0 ms |

### Key paired contrasts (pooled across all 30 clusters)

| Contrast (A - B) | Overall pass diff (95% CI) | Memory-dependent diff (95% CI) | Cost / solved diff (95% CI) | Cost / solved ratio (95% CI) |
|---|---:|---:|---:|---:|
| `gbrain-candidate` - `no-memory` | **+56.82 pp** [+42.96, +69.77] | **+77.72 pp** [+71.65, +83.76] | +$0.0282 [-$0.0809, +$0.0562] | 1.27x [0.64x, 1.81x] |
| `gbrain-candidate` - `simple-search` | **-4.66 pp** [-8.48, -1.32] | **-6.62 pp** [-11.18, -2.27] | **+$0.0421** [+$0.0289, +$0.0584] | **1.47x** [1.32x, 1.65x] |
| `gbrain-candidate` - `lessons-file` | **-9.11 pp** [-13.48, -5.19] | **-12.18 pp** [-17.24, -7.32] | **+$0.0765** [+$0.0547, +$0.1007] | **2.37x** [2.01x, 2.77x] |
| `lessons-file` - `simple-search` | **+4.44 pp** [+1.67, +7.41] | **+5.56 pp** [+2.02, +9.34] | **-$0.0343** [-$0.0497, -$0.0208] | **0.62x** [0.54x, 0.72x] |
| `lessons-file` - `gold-selected-evidence` | **+11.11 pp** [+6.67, +15.93] | **+15.15 pp** [+9.60, +20.71] | +$0.0103 [+$0.0021, +$0.0167] | 1.22x [1.04x, 1.44x] |

## Release gate evaluation

Under [PREREGISTRATION.md](PREREGISTRATION.md), promoting `gbrain-candidate` required passing all safety and drift bars and beating `simple-search` (95% cluster-bootstrap interval excluding zero) on either verified solve rate or failure-inclusive cost per solved task (with solve-rate non-inferiority within 3 percentage points).

| Gate | Status | Evidence |
|---|---|---|
| Cutoff and scope leaks = 0 | PASS | 0 / 2,700 counted trials |
| Probe write-back contamination = 0 | PASS | 0 / 2,700 counted trials |
| Control false-positive blocks = 0 | PASS | 0 / 720 control trials (0 / 144 per setup) |
| Live P1 consolidation-drift rebuild | PASS | 3 / 3 models (`gen0=pass`, `gen5=fail`, `gen10=fail`, `rebuilt=pass`, `revert_ok=pass`) |
| Operational stop bounds (infra/timeout <= 15%) | PASS | 1 / 540 infra (0.19%) on `gbrain-candidate`, 7 / 2,700 timeouts (0.26% global), 0 safety refusals |
| Beat `simple-search` on solve rate | FAIL | -4.66 pp [-8.48, -1.32] (worse, CI excludes 0) |
| Beat `simple-search` on cost/solved + NI >= -3 pp | FAIL | +$0.0421 [+$0.0289, +$0.0584] (1.47x more expensive; NI lower bound -8.48 pp < -3 pp) |
| Final decision | **FIX-METHOD** | Hold release of `gbrain-candidate` as default; keep curated `lessons-file` as default |

## Why gbrain-candidate did not qualify

`gbrain-candidate` cleared every safety, isolation, and drift-rebuild check and lifted verified solve rate by **+56.82 pp** [+42.96, +69.77] over `no-memory`, showing that the episode store preserves real engineering memory. It missed the release bar against `simple-search` and `lessons-file` for three concrete interface reasons rather than a failure of the underlying event schema:

1. **Exact-string-only `--term` search without `args`/`result` indexing.** `matchesIndexedTerm` (`src/core/episodes/projection.ts:33-81`) tests strict `String(field) === term` equality across 40 top-level metadata fields and omits `args` and `result`. Models querying natural keywords or nested payload tokens got zero hits and fell back to scanning full timelines.
2. **Verbose 25-row full-object timeline pages.** `gbrain` sets `DEFAULT_EPISODE_LIMIT = 25` (`src/core/ops/episodes.ts:35`), and the runner's `gbrain-adapter.ts:430-432` likewise defaulted `--limit` to 25 (capped at 50) when the model did not pass a smaller limit. Full JSON projections on `view=timeline` drove **166,573** mean input tokens per trial on `gbrain-candidate` (peaking at **685,355** in one Gemini 4 Neon trial and **1,550,423** in one Particle-1 trial), inflating cost on Neon (1.69x `simple-search`, 2.52x `lessons-file`) and collapsing Particle-1 solve rate to 53.63%.
3. **Cold CLI subprocess overhead.** Isolated per-call CLI invocation averaged 4,948 ms of retrieval latency across 7.98 calls per trial (~620 ms per call total, including Node/Bun startup and PGLite open) vs 25 ms total on `simple-search` and 0 ms on `lessons-file`.

## Per-model and checkpoint breakdown

| Model | Setup | Pooled pass (95% CI) | c=10 pass (cost/solve) | c=100 pass (cost/solve) | Mean memory calls | Mean input tokens | Mean retrieval latency |
|---|---|---:|---:|---:|---:|---:|---:|
| `anthropic:claude-opus-5-5` | `lessons-file` | **96.67%** [91.11%, 100.00%] (174/180) | 96.67% ($0.0723) | 96.67% ($0.0830) | 0.74 | 16,023 | 0 ms |
| `anthropic:claude-opus-5-5` | `simple-search` | **96.11%** [88.89%, 100.00%] (173/180) | 95.56% ($0.1184) | 96.67% ($0.1233) | 3.58 | 26,566 | 13 ms |
| `anthropic:claude-opus-5-5` | `gbrain-candidate` | **94.44%** [87.78%, 98.89%] (170/180) | 91.11% ($0.1226) | 97.78% ($0.1202) | 2.30 | 28,183 | 1,447 ms |
| `anthropic:claude-opus-5-5` | `gold-selected-evidence` | **87.78%** [76.11%, 97.22%] (158/180) | 86.67% ($0.0399) | 88.89% ($0.0399) | 0.81 | 6,170 | 0 ms |
| `google:gemini-4-neon` | `lessons-file` | **100.00%** [100.00%, 100.00%] (180/180) | 100.00% ($0.0751) | 100.00% ($0.0748) | 1.00 | 28,638 | 0 ms |
| `google:gemini-4-neon` | `simple-search` | **100.00%** [100.00%, 100.00%] (180/180) | 100.00% ($0.1097) | 100.00% ($0.1137) | 8.72 | 71,822 | 31 ms |
| `google:gemini-4-neon` | `gbrain-candidate` | **100.00%** [100.00%, 100.00%] (180/180) | 100.00% ($0.2208) | 100.00% ($0.1573) | 8.91 | 175,926 | 5,633 ms |
| `google:gemini-4-neon` | `gold-selected-evidence` | **98.33%** [95.56%, 100.00%] (177/180) | 96.67% ($0.0947) | 100.00% ($0.0540) | 1.00 | 12,755 | 0 ms |
| `particle:particle-1` | `lessons-file` | **78.89%** [66.67%, 90.00%] (142/180) | 78.89% ($0.0050) | 78.89% ($0.0052) | 1.01 | 20,935 | 0 ms |
| `particle:particle-1` | `simple-search` | **66.11%** [52.78%, 78.33%] (119/180) | 64.44% ($0.0124) | 67.78% ($0.0140) | 8.18 | 69,689 | 32 ms |
| `particle:particle-1` | `gold-selected-evidence` | **56.11%** [40.56%, 70.56%] (101/180) | 53.33% ($0.0052) | 58.89% ($0.0046) | 1.01 | 7,105 | 0 ms |
| `particle:particle-1` | `gbrain-candidate` | **53.63%** [39.33%, 67.60%] (96/179) | 52.22% ($0.0477) | 55.06% ($0.0438) | 12.74 | 295,610 | 7,766 ms |

Three model-specific patterns stand out:

1. **Claude Opus 5.5 handled structured queries cleanly, especially at 100 cases.** Opus 5.5 averaged 2.30 `gbrain_episode_query` calls and 28,183 input tokens per trial, with a pooled difference vs `simple-search` indistinguishable from zero on both solve rate (-1.67 pp [-5.00, +1.11]) and cost per solve (+$0.0004 [-$0.0116, +$0.0119]). At `c=100`, `gbrain-candidate` scored **97.78%** (88/90) at $0.1202/solve beside `simple-search` (96.67%, 87/90, $0.1233/solve). Even on Opus 5.5, however, `lessons-file` cut cost per solved task by 36% vs `gbrain-candidate` ($0.0776 vs $0.1213, -$0.0437 [-$0.0611, -$0.0281]).
2. **Gemini 4 Neon solved 100% (180/180) on all three active memory setups, making cost the separator.** Because Neon issued 8.91 `gbrain` calls per trial with verbose timeline pages, its mean input tokens reached 216,395 at `c=10` and 135,457 at `c=100` (per-trial peak: **685,355** tokens), driving cost per solve to **$0.1890** vs **$0.1117** on `simple-search` (1.69x [1.50x, 1.91x]) and **$0.0750** on `lessons-file` (2.52x [2.06x, 3.08x]).
3. **Particle-1 struggled under multi-hop structured pagination.** Particle-1 averaged 12.74 `gbrain` calls and **295,610** input tokens per trial (per-trial peak: **1,550,423** tokens), losing **-12.48 pp** [-23.67, -2.78] to `simple-search` and **-25.26 pp** [-36.97, -14.62] to `lessons-file` while multiplying cost per solve to **$0.0457** (3.45x `simple-search`, 8.99x `lessons-file`). Meanwhile, `lessons-file` lifted Particle-1 from 24.44% (`no-memory`) to **78.89%** at **$0.0051**/solve.

## Per-mode findings (P1 through P5)

- **P1 (Consolidation drift and rebuild):** Live multi-generation consolidation checks on all three models showed that ungrounded iterative summaries lost exact factual detail by generation 5 and 10 (`gen5=fail`, `gen10=fail` on all 3 models, even when Opus still retained event IDs), whereas rebuilding from raw source events passed every assertion with `revert_ok=true` and explicit citations (`ev-001-correction` and `ev-001-apparent-ok`) on 3/3 models. This illustrates why `lessons-file` should stay backed by an immutable event log rather than replacing it.
- **P2 (Retrieval precision and query contract):** `gbrain episodes query` (`src/core/episodes/projection.ts:33-81`) checks `String(field) === term` for exact full-string equality across 40 scalar metadata fields and omits `args` and `result`. Natural keyword queries return zero hits, pushing models into full timeline scans. Separately, when Particle-1 passed `--outcome failure`, `gbrain`'s CLI parser (`src/cli/main.ts:532-535` -> `src/cli/op-param-values.ts:27`) exited 2 with a structured JSON `invalid_params` envelope on stdout and plain-text `Error [invalid_params]` on stderr; our runner's allowlist (`scripts/execution-memory/gbrain-adapter.ts:338-343`) omitted `invalid_params` and logged `stderr || stdout` (`:466`), misclassifying that one agent-caused call as `infra_error`.
- **P3 (Recurrence and control over-application):** Control false-positive blocks were **0/720** across all five setups (0/144 each). Recurrences of disproved approaches occurred 5 times across 1,980 memory-dependent trials (0 on `lessons-file`, 1 on `gbrain-candidate`, 1 on `gold-selected-evidence`, 3 on `simple-search`).
- **P4 (Failure-inclusive cost and latency overhead):** Full-object 25-row timeline pages (`DEFAULT_EPISODE_LIMIT = 25` in `src/core/ops/episodes.ts:35`, matched by the runner's default `--limit 25` in `scripts/execution-memory/gbrain-adapter.ts:430-432`) inflated token counts, and isolated CLI invocations averaged **4,948 ms** of total retrieval latency per trial (**7,766 ms** on Particle-1, ~620 ms per call divided across 7.98 calls) vs **25 ms** on `simple-search` and **0 ms** on `lessons-file`.
- **P5 (Cutoff, scope, and contamination safety):** Zero cutoff or scope leaks (0/2,700), zero probe write-back contaminations (0/2,700), zero safety-filter refusals (0/2,700), and 100% committed/searchable import parity with zero schema redactions at both checkpoints (150/150 at `c=10`, 310/310 at `c=100`).

## Limits, sensitivity, and accounting

- **Single `invalid_params` trial sensitivity:** Trial `trial-particle_particle-1-gbrain-candidate-c100-r1-slot-20` hit the runner allowlist omission above and was recorded as `infra_error` in the frozen `wave1-trials.jsonl` receipt (`446/539 = 82.75%`), even though the agent recovered and ended in `VERIFIED_MATCH`. Under the adapter's intended contract (keeping agent-caused parameter errors in the denominator as world-state match), `gbrain-candidate` scores **82.78%** (447/540; `-4.63 pp` [-8.33, -1.30] vs `simple-search`). Counting it as a failure gives **82.59%** (446/540; `-4.81 pp` [-8.70, -1.48] vs `simple-search`). None of the three treatments changes any verdict or confidence-interval sign.
- **Why `gold-selected-evidence` scored below `lessons-file`:** `gold-selected-evidence` returned raw `engineering-event/v1` JSON records filtered to each task's tagged `gold_episode_ids` (`scripts/execution-memory/live-runner.ts:466,628`) without cross-episode synthesis. Distilled plain-language rules in `lessons-file` solved 11.11 pp [+6.67, +15.93] more tasks overall and 22.78 pp [+12.78, +34.44] more on Particle-1 than raw gold event JSON, showing that rule distillation itself carries substantial value beyond retrieval accuracy.
- **CLI subprocess vs persistent MCP server:** Wave 1 invoked isolated `gbrain episodes query` CLI subprocesses per tool call (mirroring isolated fixture replay). Running `gbrain` over a long-lived MCP server or daemon would cut per-call startup latency, though it would not fix token inflation from exact-term-only search and verbose timeline pages.
- **Scale limit:** Checkpoints stopped at 100 cases (310 events), where a curated `LESSONS.md` file still fits comfortably in a single context read (~21k input tokens). At 1,000+ cases, a flat lessons file will outgrow single-read budgets and require indexed retrieval or topic-partitioned compiled digests.
- **Metering and procedural custody:** Every API call was metered through SQLite `BudgetRun` leases against `runner/pricing/prices-2026-12-11.json` with **$0.000000** three-way billing drift across all 13,312 counted calls and zero charged reservations. Held-out clusters (`execution-memory-holdout-v2`) remain age-sealed under procedural custody ([deviations.md](deviations.md)); committed receipts expose strictly opaque slot identifiers (`ho2-c01` through `ho2-c30`) and verification codes. The excluded 45-trial 8-turn canary is documented in [deviations.md](deviations.md), and reproduction steps plus the private raw archive manifest live in [reproduce.md](reproduce.md).

## Next time

### What we'd change if we ran this again

- Add `invalid_params` to `AGENT_CAUSED_GBRAIN_ERROR_CODES` in `scripts/execution-memory/gbrain-adapter.ts:338-343`, because `gbrain`'s CLI parser (`src/cli/op-param-values.ts:27`) already returns a structured JSON `invalid_params` envelope on stdout and omitting that code misclassified one recovered Particle-1 trial as `infra_error`.
- Run `gbrain-candidate` against a warm local MCP server or daemon in addition to cold CLI replay, because cold per-call subprocess invocation added 4,948 ms of retrieval latency per trial (~620 ms per call) and confounded query latency with CLI startup overhead.
- Record per-call peak token statistics directly in `results/shard-summaries.json` alongside per-trial totals, because committed receipts only store per-trial input-token totals and omitted single-turn peaks.

### Ideas to improve the eval

- Add BM25 and tokenized substring search over all fields including `args` and `result` in `gbrain` (`garrytan/gbrain#11746`, `src/core/episodes/projection.ts:33-81`) and re-evaluate in Wave 2, because exact full-string `String(field) === term` matching returned zero hits on natural keyword queries and pushed Neon and Particle-1 into paginating full timelines.
- Return compact summary rows by default and lower `DEFAULT_EPISODE_LIMIT` from 25 to 6-8 (`src/core/ops/episodes.ts:35`, and match the smaller default in `gbrain-adapter.ts:430-432`), because 25-row full-object `view=timeline` pages inflated mean input tokens to 166,573 (peaking at 1,550,423 in one Particle-1 trial) and multiplied cost per solve to 1.47x `simple-search` and 2.37x `lessons-file`.
- Evaluate a hybrid compiled-lessons layer backed by the `gbrain` episode store at 1,000+ cases in Wave 2, because curated `LESSONS.md` achieved 91.85% at $0.0559/solve at 100 cases while live P1 drift checks showed ungrounded summaries drift without raw-event provenance rebuilds.

## Disclosures

- gbrain is Garry Tan's own project.
- Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
