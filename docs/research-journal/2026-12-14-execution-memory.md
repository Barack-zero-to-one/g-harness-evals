# 2026-12-14: A curated LESSONS.md file beat keyword search and a structured episode store on solve rate and cost

- **Date:** 2026-12-14
- **Study folder:** [docs/benchmarks/2026-12-execution-memory/report.md](../benchmarks/2026-12-execution-memory/report.md)
- **Evaluated models (exact IDs):** `anthropic:claude-opus-5-5`, `google:gemini-4-neon`, `particle:particle-1`
- **Harness & version:** Execution-memory benchmark harness at commit `e22d513d0109` with `gbrain-candidate` pinned to `garrytan/gbrain#11746@7da23de9c1c3`
- **Status / verdict:** `FIX-METHOD` on `gbrain-candidate`; default to curated `LESSONS.md` (`lessons-file`) at this corpus scale

## 1. Question

When an agent returns to recurring software-engineering failure modes across prior sessions, does structured episode storage (`gbrain-candidate`) beat a concise curated `LESSONS.md` file (`lessons-file`), plain keyword search (`simple-search`), or no memory on verified solve rate and cost per solved task?

## 2. What changed our mind

**A small, curated `LESSONS.md` file outperformed every other practical memory setup on both verified solve rate and cost per solve, and even beat the gold-evidence oracle on solve rate.** Across 2,700 counted trials over 30 sealed task clusters and 3 models:

- **`lessons-file`:** **496/540 (91.85% `[86.67%, 96.30%]`)** at **$0.0559 `[$0.0502, $0.0620]`** per solve ($0.0571 including curation cost).
- **`simple-search`:** **472/540 (87.41% `[81.67%, 92.41%]`)** at **$0.0902 `[$0.0730, $0.1091]`** per solve.
- **`gbrain-candidate`:** **446/539 (82.75% `[76.95%, 88.15%]`)** at **$0.1324 `[$0.1079, $0.1592]`** per solve (1 Particle-1 trial excluded for a runner error).
- **`gold-selected-evidence` (oracle):** **436/540 (80.74% `[72.78%, 87.96%]`)** at **$0.0456 `[$0.0364, $0.0566]`** per solve.

**Scope of this decision:** At up to 100 accumulated cases, where a curated lessons file still fits in a single read, default to a concise curated `LESSONS.md` rebuilt from grounded source logs rather than exposing raw structured episode queries by default. This result does **not** prove structured retrieval loses once memory grows past a single-file context budget, nor does it evaluate a warm persistent daemon for `gbrain-candidate`.

## 3. Observed behavior vs hypothesis

We expected structured episode storage (`gbrain-candidate`) to hold an edge as case history grew from 30 to 100 cases by retrieving targeted past episodes without stuffing unrelated notes into context.

Instead, two structural mechanisms decided the outcome:

- **Single-read density beat interactive querying:** Even at the 100-case checkpoint, the entire curated `LESSONS.md` fit cleanly into one file read, giving the agent distilled operational rules immediately without paying extra turns to formulate search queries or sift noisy raw transcripts.
- **Cold subprocess overhead and retrieval friction hurt `gbrain-candidate`:** Each `gbrain-candidate` lookup spawned a cold CLI process and consumed extra reasoning turns, raising cost per solve to 2.37x `lessons-file` ($0.1324 vs $0.0559) while solving 9.1 percentage points fewer tasks.
- **Why `lessons-file` beat even the oracle:** Distilled, actionable lessons prevented recurring mistakes more reliably than handing the agent raw gold-selected historical evidence (91.85% vs 80.74%).

## 4. Model effect vs harness effect

- **Harness effect dominated:** The ranking of practical memory architectures (`lessons-file` > `simple-search` > `gbrain-candidate`) reflects how the harness delivers prior experience (one upfront distilled read vs iterative search vs cold structured queries) rather than one model's quirk.
- **Model effect:** Testing across three distinct model tiers (`claude-opus-5-5`, `gemini-4-neon`, and budget `particle-1`) confirmed that curation and upfront readability help both frontier and low-cost models, while multi-step query overhead penalizes cost per solve across the board.

## 5. Conditions & sample size

- **Task set:** 30 sealed held-out task clusters (procedural custody; task prompts and curated lessons text stay sealed), evaluated at two replay checkpoints (30 and 100 historical cases).
- **Sample size:** **2,700 counted trials** (30 clusters x 5 setups x 3 models x 2 checkpoints x 3 attempts; 539 scored for `gbrain-candidate` due to 1 Particle-1 runner error, 540 for each other setup).
- **Models:** `anthropic:claude-opus-5-5`, `google:gemini-4-neon`, `particle:particle-1`.
- **Add-on pin:** `garrytan/gbrain#11746@7da23de9c1c3`.
- **Grading:** Deterministic task verifiers; zero model-judge calls.

## 6. Limitations

- **Corpus size stayed within single-file range:** At 100 historical cases, `LESSONS.md` still fit in one read. This study does not test what happens at 1,000+ cases where a single flat file overflows context or dilutes attention.
- **Cold CLI invocation penalty:** `gbrain-candidate` paid cold subprocess startup on every query; a warm daemon or in-process server would change latency and could change agent query behavior.
- **Sealed inputs:** Task prompts and generated `LESSONS.md` text stay under sealed custody, so external readers can recompute all aggregate statistics offline but cannot inspect raw task bodies.

## 7. Counterexamples & nulls

- **Oracle cost floor:** `gold-selected-evidence` was cheaper per solve ($0.0456 vs $0.0559) because it injected targeted evidence with zero search turns, yet still trailed `lessons-file` by 11.1 percentage points in solve rate (80.74% vs 91.85%), showing that *synthesis* into clear operational lessons mattered more than raw retrieval precision alone.
- **Consolidation-drift check:** Live consolidation-drift rebuild receipts across all 3 models were recorded in the archive; curated files require periodic grounded rebuilds to avoid stale or conflicting lessons over longer horizons.

## 8. Pinned evidence & reproduction

- **Frozen study plan & execution commit:** `e22d513d0109` ([PREREGISTRATION.md](../benchmarks/2026-12-execution-memory/PREREGISTRATION.md), [report.md](../benchmarks/2026-12-execution-memory/report.md), PR #83, frozen evidence `9bf3370c`).
- **(a) Reproducing the analysis from archived results (offline, keyless, $0):**
  ```sh
  bun run verify -- --run 2026-12-execution-memory
  bun test ./tests/execution-memory.test.ts
  ```
  Rebuilds all published aggregate tables and verifies all committed analysis receipts and unit tests offline with zero API keys. Does not re-execute model inference or decrypt sealed prompts.
- **(b) Rerunning the underlying model experiment (paid API, live execution):**
  Requires live `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, and `PARTICLE_API_KEY` credentials, the pinned `gbrain` build (`#11746@7da23de9c1c3`), and access to the sealed task bank (or a public task bank mapped to the same runner contract). See [reproduce.md](../benchmarks/2026-12-execution-memory/reproduce.md) and [PREREGISTRATION.md](../benchmarks/2026-12-execution-memory/PREREGISTRATION.md).

## 9. Corrections & linked updates

- Related returning-project memory findings: [2026-12-06: Owner identity and returning-project memory](2026-12-06-owner-identity-and-return-memory.md) (where plain `CLAUDE.md`/`AGENTS.md` + `notes/` similarly beat early `gbrain` session import on Codex). No post-publication errata recorded as of 2026-12-16.

## 10. Next test

Benchmark a **warm-daemon `gbrain` build** that compiles grounded episode logs into a compact per-task lesson brief (combining structured storage at 500 to 1,000+ cases with single-read delivery) against a flat `LESSONS.md` file once corpus size exceeds comfortable single-file context. Until it beats `lessons-file` on verified solve rate and cost per solve, keep `LESSONS.md` as the default.
