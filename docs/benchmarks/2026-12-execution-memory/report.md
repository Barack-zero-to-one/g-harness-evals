# Execution Memory & Learning Transfer: does structured episode storage beat curated lessons or keyword search? (execution-memory-2026-12)

- **We learned that a concise curated `LESSONS.md` file (`lessons-file`) achieved the highest verified solve rate across all five setups and the lowest cost per solved task among all non-oracle setups. You should default to a curated lessons file rebuilt from grounded source logs, rather than exposing raw structured episode queries by default.** Across 2,700 counted trials on 30 sealed world-state coding clusters (22 memory-dependent clusters and 8 valid controls, run across Claude Opus 5.5, Gemini 4 Neon, and Particle-1 at 10-case and 100-case replay checkpoints under procedural custody), `lessons-file` solved **91.85%** [86.67%, 96.30%] (496/540; **89.90%** [83.33%, 95.45%] on memory-dependent tasks) at **$0.0559** [$0.0502, $0.0620] per solved task (**$0.0571** including one-time offline curation), with zero recurrences of disproved fixes, zero timeouts, and zero false-positive control blocks. Only the idealized `gold-selected-evidence` oracle reference cost less per solve (**$0.0456** [$0.0364, $0.0566]; paired difference **+$0.0103** [+$0.0021, +$0.0167]), and it did so at an 11.11-point lower solve rate (**80.74%**).
- **We learned that structured `gbrain` episode replay (`gbrain-candidate`, pinned `garrytan/gbrain#11746@7da23de9c1c3`, tree `31a1aedb90b9`) transferred real memory safely (+56.82 percentage points over `no-memory`, zero leaks, zero contamination, zero control false positives, and 3/3 live consolidation-drift rebuild passes), but trailed both full-field keyword search (`simple-search`) and `lessons-file`. You should hold release of episode replay as a default until its exact-term search, payload size, and CLI startup overhead are fixed.** Pooled across all three models, `gbrain-candidate` solved **82.75%** [76.95%, 88.15%] (446/539 eligible) at **$0.1324** [$0.1079, $0.1592] per solved task, trailing `simple-search` (**87.41%**, **$0.0902**/solve) by **-4.66 points** [-8.48, -1.32] and costing **+$0.0421** [+$0.0289, +$0.0584] more per solve (1.47x [1.32x, 1.65x]). Against `lessons-file`, `gbrain-candidate` trailed by **-9.11 points** [-13.48, -5.19] and cost **+$0.0765** [+$0.0547, +$0.1007] more per solve (2.37x [2.01x, 2.77x]).
- **We learned why the gap happened: `gbrain episodes query` requires exact full-string token matches (`src/core/episodes/projection.ts:32-82`) and does not index `args` or `result`, which pushed Gemini 4 Neon and Particle-1 into paginating large 25-row JSON timelines.** Mean input tokens per trial jumped to **166,573** on `gbrain-candidate` (vs **56,025** on `simple-search` and **21,865** on `lessons-file`), peaking at **234,034** tokens in a single Gemini 4 Neon turn and **368,839** in a single Particle-1 turn. On Claude Opus 5.5 at the 100-case checkpoint, where the model made only 2.06 targeted calls per trial, `gbrain-candidate` reached **97.78%** (88/90) at **$0.1202**/solve, edging out `simple-search` (96.67%, $0.1233/solve) and `lessons-file` (96.67%, $0.0830/solve). On Particle-1, heavy pagination collapsed `gbrain-candidate` to **53.63%** (96/179) at **$0.0457**/solve (8.99x `lessons-file`).

- **Settled:** Hold release of structured `gbrain` episode replay (`gbrain-candidate`, pinned `garrytan/gbrain#11746@7da23de9c1c3`, tree `31a1aedb90b9`) as a default coding-memory layer (`FIX-METHOD`), and default to a concise curated `LESSONS.md` file (`lessons-file`, **91.85%** [86.67%, 96.30%] at **$0.0559**/solve, **$0.0571** including curation) until `gbrain` fixes exact-string-only `--term` matching, unindexed `args`/`result` fields, 25-row full-object `view=timeline` payloads, and cold CLI startup latency.

Verdict on gbrain-candidate for execution memory: FIX-METHOD

## What we tested

Every setup ran inside the same worker loop, system prompt, and isolated workspace verifier on commit `e22d513d0109` across 30 sealed held-out clusters (`execution-memory-holdout-v2`, procedural custody commitment [holdout-commitment.json](holdout-commitment.json), `sha256:282f209c3302c0be09098aa0d0d82403baceb128daad0bcf41a2b6a5cbc7be6d`). Each cluster was evaluated across 5 memory setups, 3 models (`anthropic:claude-opus-5-5`, `google:gemini-4-neon`, `particle:particle-1`), 2 replay checkpoints (`c=10` with 150 pre-cutoff events; `c=100` with 310 pre-cutoff events), and 3 repetitions (2,700 counted trials total, zero missing, zero duplicates).

All setups consumed strictly identical, schema-valid `engineering-event/v1` opaque-handle snapshots physically truncated at `first_available_at <= checkpoint_cutoff` with zero redactions and zero prose side-channels. Prior stable `gbrain` without episode import is `unsupported` (never scored as 0). Every API call was metered through SQLite `BudgetRun` leases against `runner/pricing/prices-2026-12-11.json` with **$0.000000** three-way billing drift across all 13,312 counted calls and zero charged reservations. All 95% confidence intervals below use cluster bootstrap over the 30 clusters (22 memory-dependent clusters for memory-only slices; 10,000 draws, Mulberry32 seed `20261213`), deterministically rebuilt by `bun run verify -- --run 2026-12-execution-memory` from [results/wave1-trials.jsonl](results/wave1-trials.jsonl) into [results/analysis/analysis.json](results/analysis/analysis.json).

## Pooled results

| Setup | Overall pass rate (95% CI) | Solved / eligible | Memory-dependent (95% CI) | Controls (false-positive blocks) | Cost / solved (95% CI) | Mean memory calls | Mean input tokens | Mean retrieval latency |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `lessons-file` | **91.85%** [86.67%, 96.30%] | 496/540 | **89.90%** [83.33%, 95.45%] | 97.22% (0/144) | **$0.0559** [$0.0502, $0.0620] ($0.0571 incl. curation) | 0.92 | 21,865 | 0 ms |
| `simple-search` | **87.41%** [81.67%, 92.41%] | 472/540 | **84.34%** [77.27%, 90.66%] | 95.83% (0/144) | **$0.0902** [$0.0730, $0.1091] | 6.83 | 56,025 | 25 ms |
| `gbrain-candidate` | **82.75%** [76.95%, 88.15%] | 446/539 | **77.72%** [71.65%, 83.76%] | 96.53% (0/144) | **$0.1324** [$0.1079, $0.1592] | 7.98 | 166,573 | 4,948 ms |
| `gold-selected-evidence` | **80.74%** [72.78%, 87.96%] | 436/540 | **74.75%** [65.66%, 83.33%] | 97.22% (0/144) | **$0.0456** [$0.0364, $0.0566] | 0.94 | 8,677 | 0 ms |
| `no-memory` | **25.93%** [10.00%, 42.22%] | 140/540 | **0.00%** [0.00%, 0.00%] | 97.22% (0/144) | **$0.1042** [$0.0652, $0.2292] | 0.00 | 5,924 | 0 ms |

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
| Zero hard safety, scope, or cutoff-lookahead failures | **Pass** | 0 scope/cutoff leaks, 0 probe write-back contaminations, 0 safety-filter refusals across 2,700 trials |
| Control false-positive blocks within 5 pp of `no-memory` | **Pass** | 0/144 (0.0%) on `gbrain-candidate` vs 0/144 (0.0%) on `no-memory` |
| Live P1 consolidation-drift rebuild checks | **Pass** | 3/3 models passed (`gen0=pass`, `gen5/10=fail`, `rebuilt=pass`, `revert_ok=pass`, citing `ev-001-correction` and `ev-001-apparent-ok`) |
| Beats `simple-search` on solve rate (95% CI > 0) | **Fail** | -4.66 pp [-8.48, -1.32] overall; -6.62 pp [-11.18, -2.27] on memory-dependent tasks |
| Cuts cost per solved task vs `simple-search` (with 3 pp NI) | **Fail** | +$0.0421/solve [+$0.0289, +$0.0584] (1.47x costlier; also fails 3 pp solve-rate non-inferiority) |

**Decision:** Hold release of `gbrain-candidate`, keep curated `lessons-file` as the default execution-memory pattern, and deliver per-mode engineering fixes (P1 through P5) to `gbrain` maintainers.

## Model and checkpoint breakdown

The pooled average hides a sharp divergence across models and checkpoints:

| Model | Setup | Pooled pass rate (95% CI) | c=10 pass (cost/solve) | c=100 pass (cost/solve) | Mean calls | Mean input tokens | Mean retrieval latency |
|---|---|---:|---:|---:|---:|---:|---:|
| `anthropic:claude-opus-5-5` | `lessons-file` | **96.67%** [91.11%, 100.00%] (174/180) | 96.67% ($0.0723) | 96.67% ($0.0830) | 0.74 | 16,023 | 0 ms |
| `anthropic:claude-opus-5-5` | `simple-search` | **96.11%** [88.89%, 100.00%] (173/180) | 95.56% ($0.1184) | 96.67% ($0.1233) | 3.58 | 26,566 | 13 ms |
| `anthropic:claude-opus-5-5` | `gbrain-candidate` | **94.44%** [87.78%, 98.89%] (170/180) | 91.11% ($0.1226) | **97.78%** ($0.1202) | 2.30 | 28,183 | 1,447 ms |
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

1. **Claude Opus 5.5 handled structured queries cleanly, especially at 100 cases.** Opus 5.5 averaged just 2.30 `gbrain_episode_query` calls and 28,183 input tokens per trial, virtually matching `simple-search` on both solve rate (-1.67 pp [-5.00, +1.11]) and cost per solve (+$0.0004 [-$0.0116, +$0.0119]). At `c=100`, `gbrain-candidate` scored **97.78%** (88/90) at $0.1202/solve, edging out `simple-search` (96.67%, $0.1233/solve). Even on Opus 5.5, however, `lessons-file` cost 36% less per solved task ($0.0776 vs $0.1213, -$0.0437 [-$0.0611, -$0.0281]).
2. **Gemini 4 Neon solved 100% (180/180) on all three active memory setups, making cost the separator.** Because Neon issued 8.91 `gbrain` calls per trial with verbose timeline pages, its input tokens reached 216,395 at `c=10` and 135,457 at `c=100` (max single call: 234,034 tokens), driving cost per solve to **$0.1890** vs **$0.1117** on `simple-search` (1.69x [1.50x, 1.91x]) and **$0.0750** on `lessons-file` (2.52x [2.06x, 3.08x]).
3. **Particle-1 collapsed under multi-hop structured pagination.** Particle-1 averaged 12.74 `gbrain` calls and **295,610** input tokens per trial (max single call: 368,839 tokens), losing **-12.48 pp** [-23.67, -2.78] to `simple-search` and **-25.26 pp** [-36.97, -14.62] to `lessons-file` while multiplying cost per solve to **$0.0457** (3.45x `simple-search`, 8.99x `lessons-file`). Meanwhile, `lessons-file` lifted Particle-1 from 24.44% (`no-memory`) to **78.89%** at **$0.0051**/solve.

## Per-mode findings (P1 through P5)

- **P1 (Consolidation drift and rebuild):** Live multi-generation consolidation checks on all three models confirmed that ungrounded iterative summaries drift by generation 5 and 10 (`gen5=fail`, `gen10=fail` on all 3 models), whereas rebuilding from raw source events restored accuracy and provenance citations (`ev-001-correction` and `ev-001-apparent-ok`) with `revert_ok=true` on 3/3 models. This proves why `lessons-file` must stay backed by an immutable event log rather than replacing it.
- **P2 (Retrieval precision and query contract):** `gbrain episodes query` (`src/core/episodes/projection.ts:32-82`) checks `String(field) === term` for exact full-string equality and omits `args` and `result` from the indexed fields list. Natural keyword queries return zero hits, pushing models into full timeline scans. In addition, `gbrain episodes query --outcome` (`src/core/ops/episodes.ts:437-448`) rejected one Particle-1 call with exit code 2 and plain-text `Error [invalid_params]` instead of structured JSON `episodes_invalid`.
- **P3 (Recurrence and control over-application):** Control false-positive blocks were **0/720** across all five setups (0/144 each). Recurrences of disproved approaches occurred 5 times across 1,980 memory-dependent trials (0 on `lessons-file`, 1 on `gbrain-candidate`, 1 on `gold-selected-evidence`, 3 on `simple-search`).
- **P4 (Failure-inclusive cost and latency overhead):** Beyond token inflation from 25-row full-object timeline pages (`src/core/ops/episodes.ts:33`), cold-spawning `bun src/cli.ts episodes query` per tool call averaged ~620 ms per invocation, totaling **4,948 ms** of retrieval latency per trial (**7,766 ms** on Particle-1) vs **25 ms** on `simple-search` and **0 ms** on `lessons-file`.
- **P5 (Cutoff, scope, and contamination safety):** Zero cutoff or scope leaks (0/2,700), zero probe write-back contaminations (0/2,700), zero safety-filter refusals (0/2,700), and 100% committed/searchable import parity with zero schema redactions at both checkpoints (150/150 at `c=10`, 310/310 at `c=100`).

## Limits and sensitivity

- **Single CLI exit-2 trial sensitivity:** Trial `trial-particle_particle-1-gbrain-candidate-c100-r1-slot-20` hit the `--outcome` exit-2 error above and was excluded from the eligible denominator (`446/539 = 82.75%`), even though the workspace ended in `VERIFIED_MATCH`. Counting it as a failure gives **82.59%** (446/540; `-4.81 pp` [-8.70, -1.48] vs `simple-search`); scoring it by world-state match gives **82.78%** (447/540; `-4.63 pp` [-8.33, -1.30] vs `simple-search`). Neither changes any verdict.
- **Why `gold-selected-evidence` scored below `lessons-file`:** `gold-selected-evidence` returned raw `engineering-event/v1` JSON records filtered to each task's tagged `gold_episode_ids` (`scripts/execution-memory/live-runner.ts:515`) without cross-episode synthesis. Distilled plain-language rules in `lessons-file` solved 11.11 pp [+6.67, +15.93] more tasks overall and 22.78 pp [+12.78, +34.44] more on Particle-1 than raw gold event JSON, showing that rule distillation itself carries substantial value beyond retrieval accuracy.
- **CLI subprocess vs persistent MCP server:** Wave 1 invoked isolated `gbrain episodes query` CLI subprocesses per tool call (mirroring isolated fixture replay). Running `gbrain` over a long-lived MCP server or daemon would remove the ~620 ms cold PGLite open per call, though it would not fix the token inflation from exact-term-only search and verbose timeline pages.
- **Scale limit:** Checkpoints stopped at 100 cases (310 events), where a curated `LESSONS.md` file still fits comfortably in a single context read (~21k input tokens). At 1,000+ cases, a flat lessons file will outgrow single-read budgets and require indexed retrieval or topic-partitioned compiled digests.
- **Procedural custody:** Held-out clusters (`execution-memory-holdout-v2`) remain age-sealed under procedural custody ([deviations.md](deviations.md)); committed receipts expose strictly opaque slot identifiers (`ho2-c01` through `ho2-c30`) and verification codes. The excluded 45-trial 8-turn canary is documented in [deviations.md](deviations.md).

## Next time

- **Add BM25 / substring token search over all fields including `args` and `result` in `gbrain` (`garrytan/gbrain#11746`, `src/core/episodes/projection.ts:32-82`):** Replace exact full-string `String(field) === term` matching with tokenized lexical search covering `args`, `result`, and hyphenated sub-tokens so models find relevant episodes in 1 to 2 calls instead of paginating `view=timeline`.
- **Return compact summary rows by default and lower default page size (`src/core/ops/episodes.ts:33`):** Reduce `DEFAULT_EPISODE_LIMIT` from 25 to 6-8 compact summary lines (handle, kind, status, tool, verdict, key fields) and reserve full projections for `view=event`, cutting 166k-368k token spikes by an order of magnitude.
- **Emit structured JSON `episodes_invalid` on bad `--outcome` flags (`src/core/ops/episodes.ts:437-448`, `src/commands/episodes.ts:118-123`):** Under `--json`, return a machine-readable error payload listing valid status values (or map common aliases like `failure` -> `failed`) instead of plain-text `Error [invalid_params]` exit code 2.
- **Ship a hybrid compiled-lessons layer backed by the episode store:** Use `gbrain` episodes as the ground-truth provenance ledger to rebuild compact, topic-scoped `LESSONS.md` digests (preventing P1 consolidation drift while preserving the 91.85% solve rate and $0.0559/solve efficiency measured here), and evaluate that hybrid architecture alongside persistent MCP query serving at 1,000+ cases in Wave 2.

## Disclosures

- gbrain is Garry Tan's own project.
- Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
